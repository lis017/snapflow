package com.aiworkscheduler.reminder;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.amqp.AmqpRejectAndDontRequeueException;
import org.springframework.amqp.core.BindingBuilder;
import org.springframework.amqp.core.Declarables;
import org.springframework.amqp.core.DirectExchange;
import org.springframework.amqp.core.QueueBuilder;
import org.springframework.amqp.rabbit.annotation.RabbitListener;
import org.springframework.amqp.rabbit.connection.CorrelationData;
import org.springframework.amqp.rabbit.core.RabbitTemplate;
import org.springframework.boot.autoconfigure.amqp.ConnectionFactoryCustomizer;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

import java.util.concurrent.TimeUnit;

@Configuration(proxyBeanMethods = false)
@ConditionalOnProperty(name = "app.reminder-events.mode", havingValue = "rabbit")
class RabbitReminderEvents {
    static final String EXCHANGE = "snapflow.reminder";
    static final String QUEUE = "snapflow.reminder.audit.v1";
    static final String DEAD = "snapflow.reminder.audit.dead.v1";
    static final String ROUTE = "outcome";

    @Bean
    Declarables reminderTopology() {
        var exchange = new DirectExchange(EXCHANGE);
        var work = QueueBuilder.durable(QUEUE).deadLetterExchange("").deadLetterRoutingKey(DEAD).build();
        var dead = QueueBuilder.durable(DEAD).build();
        return new Declarables(exchange, work, dead, BindingBuilder.bind(work).to(exchange).with(ROUTE));
    }

    @Bean
    ConnectionFactoryCustomizer reminderRabbitTimeouts() {
        return factory -> {
            factory.setHandshakeTimeout(2000);
            factory.setChannelRpcTimeout(2000);
        };
    }

    @Bean
    ReminderEventWire rabbitReminderWire(RabbitTemplate rabbit) {
        return (key, body) -> {
            var correlation = new CorrelationData();
            rabbit.convertAndSend(EXCHANGE, ROUTE, body, correlation);
            var ack = correlation.getFuture().get(3, TimeUnit.SECONDS);
            if (!ack.isAck() || correlation.getReturned() != null) {
                throw new IllegalStateException("Reminder event did not reach its queue");
            }
        };
    }

    private final ReminderOutbox outbox;
    private final ObjectMapper json;

    RabbitReminderEvents(ReminderOutbox outbox, ObjectMapper json) {
        this.outbox = outbox;
        this.json = json;
    }

    @RabbitListener(queues = QUEUE)
    void consume(String payload) {
        try {
            outbox.receive(ReminderEventRelay.decode(json, payload));
        } catch (JsonProcessingException | IllegalArgumentException malformed) {
            throw new AmqpRejectAndDontRequeueException("Invalid reminder event");
        }
    }
}
