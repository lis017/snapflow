package com.aiworkscheduler.reminder;

import org.junit.jupiter.api.AfterAll;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.testcontainers.containers.MySQLContainer;

class ReminderLifecycleMySqlIT extends ReminderLifecycleTests {
    private static final MySQLContainer<?> DATABASE = new MySQLContainer<>("mysql:8.4.13");

    @DynamicPropertySource
    static void mysqlProperties(DynamicPropertyRegistry properties) {
        DATABASE.start();
        properties.add("spring.datasource.url", DATABASE::getJdbcUrl);
        properties.add("spring.datasource.username", DATABASE::getUsername);
        properties.add("spring.datasource.password", DATABASE::getPassword);
    }

    @AfterAll
    static void stopDatabase() {
        DATABASE.stop();
    }
}
