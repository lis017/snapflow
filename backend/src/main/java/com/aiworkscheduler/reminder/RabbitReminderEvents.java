package com.aiworkscheduler.reminder;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.micrometer.core.instrument.MeterRegistry;
import org.springframework.amqp.AmqpRejectAndDontRequeueException;
import org.springframework.amqp.ImmediateRequeueAmqpException;
import org.springframework.amqp.core.BindingBuilder;
import org.springframework.amqp.core.Declarables;
import org.springframework.amqp.core.DirectExchange;
import org.springframework.amqp.core.Message;
import org.springframework.amqp.core.MessageBuilder;
import org.springframework.amqp.core.MessageDeliveryMode;
import org.springframework.amqp.core.QueueBuilder;
import org.springframework.amqp.rabbit.annotation.RabbitListener;
import org.springframework.amqp.rabbit.connection.CorrelationData;
import org.springframework.amqp.rabbit.core.RabbitTemplate;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.amqp.ConnectionFactoryCustomizer;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.dao.DataAccessException;
import org.springframework.dao.RecoverableDataAccessException;
import org.springframework.dao.TransientDataAccessException;
import org.springframework.jdbc.CannotGetJdbcConnectionException;

import java.nio.charset.StandardCharsets;
import java.util.concurrent.TimeUnit;

@Configuration(proxyBeanMethods = false)
@ConditionalOnProperty(name = "app.reminder-events.mode", havingValue = "rabbit")
class RabbitReminderEvents {
    static final String EXCHANGE = "snapflow.reminder";
    static final String QUEUE = "snapflow.reminder.audit.v1";
    static final String DELAY = "snapflow.reminder.audit.retry.v1";
    static final String DEAD = "snapflow.reminder.audit.dead.v1";
    static final String ROUTE = "outcome";
    private static final String RETRIES = "snapflow-retries";
    private static final String QUARANTINE = "snapflow-quarantine-reason";
    private static final int MAX_RETRIES = 2;

    @Bean
    Declarables reminderTopology() {
        var exchange = new DirectExchange(EXCHANGE);
        var work = QueueBuilder.durable(QUEUE).deadLetterExchange("").deadLetterRoutingKey(DEAD).build();
        var dead = QueueBuilder.durable(DEAD).build();
        var delay = QueueBuilder.durable(DELAY).quorum().ttl(1000).maxLength(10_000)
                .deadLetterExchange("").deadLetterRoutingKey(QUEUE)
                .withArgument("x-overflow", "reject-publish")
                .withArgument("x-dead-letter-strategy", "at-least-once").build();
        return new Declarables(exchange, work, delay, dead, BindingBuilder.bind(work).to(exchange).with(ROUTE));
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
        return (key, body) -> sendConfirmed(rabbit, EXCHANGE, ROUTE,
                outgoing(body.getBytes(StandardCharsets.UTF_8)).build());
    }

    @Bean
    RabbitDeliveryListener rabbitDeliveryListener(RabbitTemplate rabbit, ReminderOutbox outbox, ObjectMapper json,
                                                  MeterRegistry registry,
                                                  @Value("${app.reminder-events.rabbit-inline-retry:false}") boolean inline) {
        return new RabbitDeliveryListener(rabbit, outbox, json, registry, inline);
    }

    private static MessageBuilder outgoing(byte[] body) {
        var builder = MessageBuilder.withBody(body);
        builder.setDeliveryMode(MessageDeliveryMode.PERSISTENT).setContentType("application/json");
        return builder;
    }

    private static void sendConfirmed(RabbitTemplate rabbit, String exchange, String route, Message message) throws Exception {
        var correlation = new CorrelationData();
        rabbit.send(exchange, route, message, correlation);
        var ack = correlation.getFuture().get(3, TimeUnit.SECONDS);
        if (!ack.isAck() || correlation.getReturned() != null) {
            throw new IllegalStateException("Reminder event did not reach its queue");
        }
    }

    static class RabbitDeliveryListener {
        private final RabbitTemplate rabbit;
        private final ReminderOutbox outbox;
        private final ObjectMapper json;
        private final MeterRegistry meters;
        private final boolean inline;

        RabbitDeliveryListener(RabbitTemplate rabbit, ReminderOutbox outbox, ObjectMapper json,
                               MeterRegistry meters, boolean inline) {
            this.rabbit = rabbit;
            this.outbox = outbox;
            this.json = json;
            this.meters = meters;
            this.inline = inline;
        }

        @RabbitListener(queues = QUEUE)
        void consume(Message message) {
            int retries = 0;
            try {
                Object header = message.getMessageProperties().getHeaders().getOrDefault(RETRIES, 0);
                if (!(header instanceof Integer count) || count < 0 || count > MAX_RETRIES) {
                    throw new IllegalArgumentException("Invalid retry count");
                }
                retries = count;
                var event = ReminderEventRelay.decode(json, new String(message.getBody(), StandardCharsets.UTF_8));
                if (event == null || event.id() == null || event.kind() == null || event.reason() == null) {
                    throw new IllegalArgumentException("Invalid reminder event");
                }
                outbox.receive(event);
            } catch (JsonProcessingException | IllegalArgumentException malformed) {
                if (inline) throw new AmqpRejectAndDontRequeueException("Invalid reminder event");
                quarantine(message, retries, "INVALID_EVENT");
            } catch (DataAccessException database) {
                if (inline) throw database;
                if (retryable(database) && retries < MAX_RETRIES) {
                    handoff(DELAY, outgoing(message.getBody()).setHeader(RETRIES, retries + 1).build(), "retry");
                } else {
                    quarantine(message, retries, retryable(database) ? "RETRY_EXHAUSTED" : "DATABASE_ERROR");
                }
            }
        }

        private void quarantine(Message message, int retries, String reason) {
            handoff(DEAD, outgoing(message.getBody()).setHeader(RETRIES, retries)
                    .setHeader(QUARANTINE, reason).build(), "quarantine");
        }

        private void handoff(String queue, Message message, String category) {
            // AUTO acknowledgement follows a successful listener return. A failed or uncertain
            // transfer keeps the original eligible for redelivery.
            try {
                sendConfirmed(rabbit, "", queue, message);
                meters.counter("snapflow.reminder.rabbit.handoff", "result", category).increment();
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new ImmediateRequeueAmqpException("Reminder handoff interrupted", interrupted);
            } catch (Exception unavailable) {
                meters.counter("snapflow.reminder.rabbit.handoff", "result", "failed").increment();
                try {
                    Thread.sleep(250);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
                throw new ImmediateRequeueAmqpException("Reminder handoff unconfirmed", unavailable);
            }
        }

        private static boolean retryable(DataAccessException error) {
            return error instanceof TransientDataAccessException || error instanceof RecoverableDataAccessException
                    || error instanceof CannotGetJdbcConnectionException;
        }
    }
}
