package com.aiworkscheduler.ops;

import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.ObjectReader;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.stereotype.Component;

@Component
class ReminderSearchListener {
    private static final Logger LOG = LoggerFactory.getLogger(ReminderSearchListener.class);

    private final ObjectReader outcomeReader;
    private final ElasticReminderIndex index;

    ReminderSearchListener(ObjectMapper json, ElasticReminderIndex index) {
        this.outcomeReader = json.reader().with(JsonParser.Feature.STRICT_DUPLICATE_DETECTION)
                .with(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
        this.index = index;
    }

    @KafkaListener(topics = "${app.search.topic}")
    void project(ConsumerRecord<String, String> record) {
        ReminderDocument document;
        try {
            document = ReminderDocument.fromWire(outcomeReader.readTree(record.value()));
        } catch (JsonProcessingException | IllegalArgumentException invalid) {
            // Track the bad source position without storing or printing the input.
            LOG.warn("Ignored invalid reminder outcome at partition {} offset {}", record.partition(), record.offset());
            return;
        }
        index.write(document);
    }
}
