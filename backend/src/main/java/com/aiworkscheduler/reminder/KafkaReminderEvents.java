package com.aiworkscheduler.reminder;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.kafka.clients.admin.NewTopic;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.kafka.config.TopicBuilder;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.kafka.listener.DefaultErrorHandler;
import org.springframework.util.backoff.FixedBackOff;

import java.util.concurrent.TimeUnit;

@Configuration(proxyBeanMethods = false)
@ConditionalOnProperty(name = "app.reminder-events.mode", havingValue = "kafka")
class KafkaReminderEvents {
    static final String TOPIC = "snapflow.reminder.outcomes.v1";

    @Bean
    NewTopic reminderTopic() {
        return TopicBuilder.name(TOPIC).partitions(1).replicas(1).build();
    }

    @Bean
    ReminderEventWire kafkaReminderWire(KafkaTemplate<String, String> kafka) {
        return (key, body) -> kafka.send(TOPIC, key, body).get(3, TimeUnit.SECONDS);
    }

    @Bean
    DefaultErrorHandler reminderKafkaRetries() {
        // Keep the offset available when the receipt database is unavailable.
        return new DefaultErrorHandler(new FixedBackOff(1000L, FixedBackOff.UNLIMITED_ATTEMPTS));
    }

    private final ReminderOutbox outbox;
    private final ObjectMapper json;

    KafkaReminderEvents(ReminderOutbox outbox, ObjectMapper json) {
        this.outbox = outbox;
        this.json = json;
    }

    @KafkaListener(topics = TOPIC, groupId = "${app.reminder-events.kafka-group:snapflow-audit-v1}")
    void consume(String payload) throws JsonProcessingException {
        outbox.receive(ReminderEventRelay.decode(json, payload));
    }
}
