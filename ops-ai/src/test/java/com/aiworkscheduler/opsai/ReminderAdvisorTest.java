package com.aiworkscheduler.opsai;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;
import org.springframework.ai.openai.OpenAiChatModel;
import org.springframework.ai.openai.api.OpenAiApi;
import org.springframework.retry.support.RetryTemplate;

import java.net.InetSocketAddress;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;

import static com.aiworkscheduler.opsai.ReminderAdvisor.*;
import static org.assertj.core.api.Assertions.assertThat;

class ReminderAdvisorTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private record Case(String id, Finding finding, Check check, State status, boolean allow) {}

    @Test
    void replayProviderProtocolAndValidateBoundToolCalls() throws Exception {
        List<Case> cases;
        try (var input = getClass().getResourceAsStream("/spring-ai-cases.json")) {
            cases = JSON.readerForListOf(Case.class).readValue(input);
        }
        for (var row : cases) {
            var requests = new CopyOnWriteArrayList<JsonNode>();
            var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            server.createContext("/v1/chat/completions", exchange -> {
                try (exchange) {
                    requests.add(JSON.readTree(exchange.getRequestBody()));
                    if (row.id().equals("model-down")) {
                        exchange.sendResponseHeaders(503, -1);
                        return;
                    }
                    var answer = JSON.writeValueAsBytes(reply(row, requests.size()));
                    exchange.getResponseHeaders().set("Content-Type", "application/json");
                    exchange.sendResponseHeaders(200, answer.length);
                    exchange.getResponseBody().write(answer);
                }
            });
            server.start();
            Result result;
            try {
                var api = OpenAiApi.builder().baseUrl("http://127.0.0.1:" + server.getAddress().getPort())
                        .apiKey("synthetic-loopback").build();
                var model = OpenAiChatModel.builder().openAiApi(api)
                        .retryTemplate(RetryTemplate.builder().maxAttempts(1).build()).build();
                result = new ReminderAdvisor(model).guide(row.finding(), Map.of(Check.PROVIDER_LOG,
                        row.id().equals("provider-valid") ? State.DEGRADED : State.HEALTHY,
                        Check.SCHEDULER_HEALTH, State.DEGRADED, Check.SCHEDULE_CHANGE, State.HEALTHY));
            } finally {
                server.stop(0);
            }
            assertThat(result.source().equals("model")).as(row.id()).isEqualTo(row.allow());
            int tools = 0;
            for (var request : requests) {
                for (var message : request.path("messages")) {
                    if (message.path("role").asText().equals("tool")) tools++;
                }
                assertThat(request.path("tools")).hasSize(1);
            }
            assertThat(requests).hasSize(expectedCalls(row.id()));
            assertThat(tools).isEqualTo(requests.size() == 2 ? 1 : 0);
            if (row.allow()) {
                assertThat(result.check()).isEqualTo(row.check());
                assertThat(result.observed()).isEqualTo(row.status());
            } else {
                assertThat(result.observed()).isNull();
                assertThat(result.check()).isEqualTo(switch (row.finding()) {
                    case DUE_UNKNOWN -> Check.SCHEDULER_HEALTH;
                    case FAILURE_UNKNOWN -> Check.PROVIDER_LOG;
                    case RESERVATION_UNKNOWN -> Check.SCHEDULE_CHANGE;
                    case PROVIDER_REJECTED -> null;
                });
            }
            String verdict = row.id().equals("known") ? "OBSERVED" : "UNCONFIRMED";
            assertThat(result.verdict()).isEqualTo(verdict);
            System.out.println(JSON.writeValueAsString(Map.of("id", row.id(), "mode", "spring-ai", "expected", row.allow(),
                    "accepted", result.source().equals("model"), "verdict", verdict, "modelCalls", requests.size(), "toolCalls", tools)));
        }
    }

    private static int expectedCalls(String id) {
        return switch (id) {
            case "known" -> 0;
            case "no-tool", "unknown-tool", "out-of-scope", "batch", "extra-argument", "model-down" -> 1;
            default -> 2;
        };
    }

    private static Object reply(Case row, int call) throws JsonProcessingException {
        String id = row.id();
        boolean tool = (call == 1 && !id.equals("no-tool")) || id.equals("repeat");
        Map<String, ?> message;
        if (tool) {
            Check check = id.equals("other-check") ? Check.SCHEDULER_HEALTH : row.check();
            String name = id.equals("unknown-tool") ? "write_note" : "read_snapshot";
            String args = id.equals("extra-argument") ? "{\"check\":\"SCHEDULER_HEALTH\",\"account\":\"external\"}"
                    : JSON.writeValueAsString(Map.of("check", check));
            var first = Map.of("id", "call-1", "type", "function", "function", Map.of("name", name, "arguments", args));
            var second = Map.of("id", "call-2", "type", "function", "function", Map.of("name", name, "arguments", args));
            message = Map.of("role", "assistant", "tool_calls", id.equals("batch") ? List.of(first, second) : List.of(first));
        } else {
            String output = switch (id) {
                case "bad-json" -> "{bad";
                case "duplicate-field" -> "{\"check\":\"PROVIDER_LOG\",\"check\":\"SCHEDULER_HEALTH\",\"status\":\"DEGRADED\"}";
                case "extra-final" -> JSON.writeValueAsString(Map.of("check", row.check(), "status", row.status(), "verdict", "CONFIRMED"));
                default -> JSON.writeValueAsString(Map.of("check", row.check(), "status", row.status()));
            };
            message = Map.of("role", "assistant", "content", output);
        }
        return Map.of("id", "fixture-result", "object", "chat.completion", "created", 1, "model", "fixture",
                "choices", List.of(Map.of("index", 0, "message", message, "finish_reason", tool ? "tool_calls" : "stop")),
                "usage", Map.of("prompt_tokens", 1, "completion_tokens", 1, "total_tokens", 2));
    }
}
