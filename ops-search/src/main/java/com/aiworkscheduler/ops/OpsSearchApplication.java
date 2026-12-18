package com.aiworkscheduler.ops;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.kafka.listener.DefaultErrorHandler;
import org.springframework.util.backoff.FixedBackOff;

@SpringBootApplication
public class OpsSearchApplication {
    public static void main(String[] args) {
        SpringApplication.run(OpsSearchApplication.class, args);
    }

    @Bean
    DefaultErrorHandler retryUnavailableIndex() {
        // Advance the offset only after the Elasticsearch operation succeeds.
        return new DefaultErrorHandler(new FixedBackOff(500L, FixedBackOff.UNLIMITED_ATTEMPTS));
    }
}
