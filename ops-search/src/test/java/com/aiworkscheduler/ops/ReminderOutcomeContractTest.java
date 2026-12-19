package com.aiworkscheduler.ops;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.junit.jupiter.api.Test;

import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;

class ReminderOutcomeContractTest {
    @Test
    void incomingWireFixturesReachTheRealSearchListener() throws Exception {
        boolean baseline = Boolean.getBoolean("reminder.contract.baseline");
        var json = new ObjectMapper();
        var fixtures = json.readTree(Path.of("..", "contracts", "reminder-outcome-cases.json").toFile());
        var index = mock(ElasticReminderIndex.class);
        List<ReminderDocument> written = new ArrayList<>();
        doAnswer(call -> { written.add(call.getArgument(0)); return null; }).when(index).write(any());
        var listener = new ReminderSearchListener(json, index);
        long offset = 0;
        for (var fixture : fixtures) {
            written.clear();
            listener.project(new ConsumerRecord<>("fixture.reminders.v1", 0, offset++, "VISIT", fixture.path("payload").asText()));
            var name = fixture.path("name").asText();
            boolean expected = fixture.path("accepted").asBoolean();
            boolean accepted = !written.isEmpty();
            System.out.printf("WIRE_EVIDENCE {\"mode\":\"%s\",\"case\":\"%s\",\"expected\":%b,\"accepted\":%b}%n",
                    baseline ? "baseline" : "guarded", name, expected, accepted);
            if (!baseline) {
                assertThat(accepted).as(name).isEqualTo(expected);
                assertThat(written).hasSize(expected ? 1 : 0);
                if (name.equals("additive_future_metadata")) {
                    assertThat(json.writeValueAsString(written.getFirst())).doesNotContain("synthetic-canary");
                }
            }
        }
    }
}
