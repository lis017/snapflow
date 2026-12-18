package com.aiworkscheduler.ops;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.stereotype.Component;

@Component
class ReminderSearchListener {
    private static final Logger LOG = LoggerFactory.getLogger(ReminderSearchListener.class);

    private final ObjectMapper json;
    private final ElasticReminderIndex index;

    ReminderSearchListener(ObjectMapper json, ElasticReminderIndex index) {
        this.json = json;
        this.index = index;
    }

    @KafkaListener(topics = "${app.search.topic}")
    void project(ConsumerRecord<String, String> record) {
        ReminderDocument document;
        try {
            var outcome = json.readValue(record.value(), ReminderDocument.Outcome.class);
            if (outcome == null) throw new IllegalArgumentException("Null outcome");
            document = outcome.document();
        } catch (JsonProcessingException | IllegalArgumentException invalid) {
            // Track the bad source position without storing or printing the input.
            LOG.warn("Ignored invalid reminder outcome at partition {} offset {}", record.partition(), record.offset());
            return;
        }
        index.write(document);
    }
}
