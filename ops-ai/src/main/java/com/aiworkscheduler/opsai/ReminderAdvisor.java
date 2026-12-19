package com.aiworkscheduler.opsai;

import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.ai.chat.messages.SystemMessage;
import org.springframework.ai.chat.messages.UserMessage;
import org.springframework.ai.chat.model.ChatModel;
import org.springframework.ai.chat.prompt.Prompt;
import org.springframework.ai.converter.BeanOutputConverter;
import org.springframework.ai.model.tool.DefaultToolCallingManager;
import org.springframework.ai.model.tool.ToolCallingChatOptions;
import org.springframework.ai.model.tool.ToolCallingManager;
import org.springframework.ai.tool.function.FunctionToolCallback;

import java.io.IOException;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicReference;

public final class ReminderAdvisor {
    private static final String TOOL = "read_snapshot";
    private static final ObjectMapper JSON = new ObjectMapper().enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION)
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
    private static final BeanOutputConverter<Advice> FORMAT = new BeanOutputConverter<>(Advice.class);

    public enum Check { PROVIDER_LOG, SCHEDULER_HEALTH, SCHEDULE_CHANGE }
    public enum State { HEALTHY, DEGRADED, UNAVAILABLE }
    public enum Finding { FAILURE_UNKNOWN, DUE_UNKNOWN, RESERVATION_UNKNOWN, PROVIDER_REJECTED }
    public record Advice(Check check, State status) {}
    public record Result(String verdict, String source, Check check, State observed) {}
    public record ToolInput(Check check) {}

    private final ChatModel model;
    private final ToolCallingManager tools = DefaultToolCallingManager.builder().build();

    public ReminderAdvisor(ChatModel model) {
        this.model = model;
    }

    public Result guide(Finding finding, Map<Check, State> serverSnapshot) {
        var allowed = switch (finding) {
            case FAILURE_UNKNOWN -> List.of(Check.PROVIDER_LOG, Check.SCHEDULER_HEALTH);
            case DUE_UNKNOWN -> List.of(Check.SCHEDULER_HEALTH, Check.PROVIDER_LOG);
            case RESERVATION_UNKNOWN -> List.of(Check.SCHEDULE_CHANGE, Check.SCHEDULER_HEALTH);
            case PROVIDER_REJECTED -> List.<Check>of();
        };
        if (allowed.isEmpty()) return new Result("OBSERVED", "rules", null, null);
        var fallback = new Result("UNCONFIRMED", "fallback", allowed.getFirst(), null);
        var observed = new AtomicReference<Advice>();
        var snapshot = Map.copyOf(serverSnapshot);
        var tool = FunctionToolCallback.builder(TOOL, (ToolInput input) -> {
            if (!allowed.contains(input.check())) throw new IllegalArgumentException("Check unavailable");
            var reading = new Advice(input.check(), snapshot.getOrDefault(input.check(), State.UNAVAILABLE));
            if (!observed.compareAndSet(null, reading)) throw new IllegalStateException("Snapshot already read");
            return reading;
        }).description("Read a request-bound health signal for one allowed check").inputType(ToolInput.class).build();
        var options = ToolCallingChatOptions.builder().toolCallbacks(tool).internalToolExecutionEnabled(false).build();
        var prompt = new Prompt(List.of(
                new SystemMessage("Read one allowed signal, then reproduce that check and its observed status. "
                        + "Do not infer a cause. " + FORMAT.getFormat()),
                new UserMessage("Finding " + finding + ". Allowed checks " + allowed)), options);
        try {
            var first = model.call(prompt);
            if (!first.hasToolCalls()) return fallback;
            var calls = first.getResult().getOutput().getToolCalls();
            if (calls.size() != 1 || !TOOL.equals(calls.getFirst().name())) return fallback;
            var args = object(calls.getFirst().arguments(), "check");
            if (!allowed.contains(Check.valueOf(args.path("check").textValue()))) return fallback;
            var toolResult = tools.executeToolCalls(prompt, first);
            if (observed.get() == null) return fallback;
            var finalResponse = model.call(new Prompt(toolResult.conversationHistory(), options));
            if (finalResponse.hasToolCalls()) return fallback;
            String output = finalResponse.getResult().getOutput().getText();
            object(output, "check", "status");
            var advice = FORMAT.convert(output);
            if (!observed.get().equals(advice)) return fallback;
            return new Result("UNCONFIRMED", "model", advice.check(), advice.status());
        } catch (IOException | RuntimeException invalid) {
            return fallback;
        }
    }

    private static JsonNode object(String value, String... fields) throws IOException {
        if (value == null || value.length() > 1024) throw new IllegalArgumentException("Response exceeds contract");
        var node = JSON.readTree(value);
        if (!node.isObject() || node.size() != fields.length) throw new IllegalArgumentException("Unexpected fields");
        for (String field : fields) {
            if (!node.path(field).isTextual()) throw new IllegalArgumentException("Invalid field");
        }
        return node;
    }
}
