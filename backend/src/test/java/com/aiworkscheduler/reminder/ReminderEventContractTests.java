package com.aiworkscheduler.reminder;

import com.fasterxml.jackson.databind.ObjectMapper;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

import java.nio.file.Path;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.inOrder;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class ReminderEventContractTests {
    @Test
    void outboxRelayPublishesTheConsumerContract() throws Exception {
        var mapper = new ObjectMapper();
        var fixtures = mapper.readTree(Path.of("..", "contracts", "reminder-outcome-cases.json").toFile());
        var sample = java.util.stream.StreamSupport.stream(fixtures.spliterator(), false)
                .filter(caseNode -> caseNode.path("name").asText().equals("current_producer"))
                .findFirst().orElseThrow();
        var expected = mapper.readTree(sample.path("payload").asText());
        var id = UUID.fromString(expected.path("id").asText());
        var outbox = mock(ReminderOutbox.class);
        var wire = mock(ReminderEventWire.class);
        when(outbox.pending()).thenReturn(List.of(new ReminderOutbox.Event(id,
                ReminderPolicy.Kind.valueOf(expected.path("kind").asText()),
                ReminderOutbox.Reason.valueOf(expected.path("reason").asText()),
                expected.path("attempt").intValue(), expected.path("occurredAt").longValue())));

        var metrics = new SimpleMeterRegistry();
        try {
            new ReminderEventRelay(outbox, wire, mapper, metrics).relay();
        } finally {
            metrics.close();
        }

        var payload = ArgumentCaptor.forClass(String.class);
        var delivery = inOrder(wire, outbox);
        delivery.verify(wire).publish(eq(expected.path("kind").asText()), payload.capture());
        delivery.verify(outbox).published(id);
        assertThat(mapper.readTree(payload.getValue())).isEqualTo(expected);
        System.out.println("WIRE_PRODUCER {\"fixture\":\"current_producer\",\"matching\":true,\"fields\":5}");
    }
}
