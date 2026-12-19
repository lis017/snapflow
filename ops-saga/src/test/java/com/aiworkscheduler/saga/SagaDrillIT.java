package com.aiworkscheduler.saga;

import org.junit.jupiter.api.Test;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator;
import org.testcontainers.containers.MySQLContainer;
import org.testcontainers.lifecycle.Startables;

import java.util.List;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicLong;

import static com.aiworkscheduler.saga.PaymentGateway.Effect.CAPTURE;
import static com.aiworkscheduler.saga.PaymentGateway.Effect.REFUND;
import static org.assertj.core.api.Assertions.assertThat;

class SagaDrillIT {
    private static final long AMOUNT = 2500;

    @Test
    void fixedPaymentFaultsAcrossSeparateDatabases() {
        try (var orders = new MySQLContainer<>("mysql:8.4.13");
             var processor = new MySQLContainer<>("mysql:8.4.13")) {
            Startables.deepStart(orders, processor).join();
            var orderSource = source(orders);
            new ResourceDatabasePopulator(new ClassPathResource("saga-schema.sql")).execute(orderSource);
            var db = JdbcClient.create(orderSource);
            var gateway = new Provider(JdbcClient.create(source(processor)));
            var now = new AtomicLong(1000);
            Flow flow = new DirectFlow(db, gateway);
            for (int round = 1; round <= 3; round++) {
                var cases = scenarios(flow, gateway, now);
                long mismatches = 0;
                for (var row : cases) {
                    long balance = gateway.balance(row.id());
                    String actual = flow.state(row.id());
                    int effects = gateway.operations(row.id());
                    boolean pass = actual.equals(row.state()) && balance == row.balance() && effects == row.effects();
                    if (!pass) mismatches++;
                    assertThat(effects).isLessThanOrEqualTo(row.effects());
                    System.out.printf("SAGA_CASE round=%d mode=direct name=%s matched=%b expected=%s state=%s balance=%d expected_balance=%d effects=%d%n",
                            round, row.name(), pass, row.state(), actual, balance, row.balance(), effects);
                }
                assertThat(mismatches).isEqualTo(4);
            }
        }
    }

    private static List<Scenario> scenarios(Flow flow, Provider gateway, AtomicLong now) {
        UUID uncertain = open(flow);
        gateway.fault = Fault.CAPTURE_RESPONSE;
        flow.step(uncertain);
        flow.reconcile(uncertain);

        UUID late = open(flow);
        gateway.fault = Fault.CAPTURE_RESPONSE;
        flow.step(late);
        flow.cancel(late);
        flow.reconcile(late);
        flow.step(late);

        UUID retry = open(flow);
        flow.step(retry);
        flow.cancel(retry);
        gateway.fault = Fault.REFUND_TRANSIENT;
        flow.step(retry);
        now.addAndGet(3);
        flow.step(retry);
        flow.reconcile(retry);

        UUID reverse = open(flow);
        flow.step(reverse);
        flow.cancel(reverse);
        gateway.fault = Fault.REFUND_RESPONSE;
        flow.step(reverse);
        var refunded = gateway.latest(reverse).orElseThrow();
        flow.receive(refunded);
        flow.receive(refunded);
        flow.receive(new PaymentGateway.Receipt(reverse, AMOUNT, CAPTURE));
        flow.reconcile(reverse);

        UUID unsent = open(flow);
        flow.cancel(unsent);
        flow.step(unsent);
        return List.of(new Scenario("capture_ack_lost", uncertain, "CAPTURED", AMOUNT, 1),
                new Scenario("cancel_after_capture_ack_lost", late, "REFUNDED", 0, 2),
                new Scenario("refund_retry", retry, "REFUNDED", 0, 2),
                new Scenario("refund_replay_and_reorder", reverse, "REFUNDED", 0, 2),
                new Scenario("cancel_before_send", unsent, "CANCELLED", 0, 0));
    }

    private static UUID open(Flow flow) {
        var id = UUID.randomUUID();
        flow.open(id, AMOUNT);
        return id;
    }

    private static DriverManagerDataSource source(MySQLContainer<?> container) {
        return new DriverManagerDataSource(container.getJdbcUrl(), container.getUsername(), container.getPassword());
    }

    private record Scenario(String name, UUID id, String state, long balance, int effects) {}
    interface Flow {
        void open(UUID id, long amount);
        void step(UUID id);
        void cancel(UUID id);
        void receive(PaymentGateway.Receipt receipt);
        void reconcile(UUID id);
        String state(UUID id);
    }

    private record DirectFlow(JdbcClient db, PaymentGateway gateway) implements Flow {
        public void open(UUID id, long amount) {
            db.sql("INSERT INTO saga_order (id, amount, state) VALUES (:id, :amount, 'PENDING_CAPTURE')")
                    .param("id", id.toString()).param("amount", amount).update();
        }
        public void step(UUID id) {
            var current = state(id);
            if (current.equals("REFUND_PENDING")) transition(id, "CANCELLED");
            if (!current.equals("REFUND_PENDING") && !current.equals("PENDING_CAPTURE")) return;
            try {
                receive(gateway.perform(id, AMOUNT, current.equals("REFUND_PENDING") ? REFUND : CAPTURE));
            } catch (PaymentGateway.UncertainResult ignored) {
                // The direct comparator reaches no later source of truth.
            }
        }
        public void cancel(UUID id) { transition(id, state(id).equals("CAPTURED") ? "REFUND_PENDING" : "CANCELLED"); }
        public void receive(PaymentGateway.Receipt receipt) {
            transition(receipt.order(), receipt.effect() == CAPTURE ? "CAPTURED" : "REFUNDED");
        }
        public void reconcile(UUID id) {}
        public String state(UUID id) {
            return db.sql("SELECT state FROM saga_order WHERE id=:id").param("id", id.toString()).query(String.class).single();
        }
        private void transition(UUID id, String state) {
            db.sql("UPDATE saga_order SET state=:state WHERE id=:id").param("state", state).param("id", id.toString()).update();
        }
    }

    enum Fault { NONE, CAPTURE_RESPONSE, REFUND_TRANSIENT, REFUND_RESPONSE }
    static final class Provider implements PaymentGateway {
        private final JdbcClient ledger;
        volatile Fault fault = Fault.NONE;
        Provider(JdbcClient ledger) {
            this.ledger = ledger;
            ledger.sql("""
                    CREATE TABLE payment_ledger (
                        id VARCHAR(36) NOT NULL, effect VARCHAR(8) NOT NULL, amount BIGINT NOT NULL,
                        PRIMARY KEY (id,effect)
                    )
                    """).update();
        }
        public Receipt perform(UUID id, long amount, Effect effect) {
            var injection = fault;
            fault = Fault.NONE;
            if (effect == REFUND && injection == Fault.REFUND_TRANSIENT) throw new UncertainResult();
            if (effect == REFUND) {
                assertThat(ledger.sql("SELECT COUNT(*) FROM payment_ledger WHERE id=:id AND effect='CAPTURE' AND amount=:amount")
                        .param("id", id.toString()).param("amount", amount).query(Integer.class).single()).isEqualTo(1);
            }
            ledger.sql("""
                    INSERT INTO payment_ledger (id,effect,amount) VALUES (:id,:effect,:amount)
                    ON DUPLICATE KEY UPDATE amount=amount
                    """).param("id", id.toString()).param("effect", effect.name()).param("amount", amount).update();
            var storedAmount = ledger.sql("SELECT amount FROM payment_ledger WHERE id=:id AND effect=:effect")
                    .param("id", id.toString()).param("effect", effect.name()).query(Long.class).single();
            assertThat(storedAmount).isEqualTo(amount);
            if (effect == CAPTURE && injection == Fault.CAPTURE_RESPONSE
                    || effect == REFUND && injection == Fault.REFUND_RESPONSE) throw new UncertainResult();
            return new Receipt(id, amount, effect);
        }
        public Optional<Receipt> latest(UUID id) {
            return ledger.sql("SELECT effect,amount FROM payment_ledger WHERE id=:id ORDER BY effect DESC LIMIT 1")
                    .param("id", id.toString())
                    .query((row, index) -> new Receipt(id, row.getLong("amount"), Effect.valueOf(row.getString("effect"))))
                    .optional();
        }
        long balance(UUID id) {
            return ledger.sql("SELECT COALESCE(SUM(IF(effect='CAPTURE',amount,-amount)),0) FROM payment_ledger WHERE id=:id")
                    .param("id", id.toString()).query(Long.class).single();
        }
        int operations(UUID id) {
            return ledger.sql("SELECT COUNT(*) FROM payment_ledger WHERE id=:id")
                    .param("id", id.toString()).query(Integer.class).single();
        }
    }
}
