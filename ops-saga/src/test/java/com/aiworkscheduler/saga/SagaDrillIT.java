package com.aiworkscheduler.saga;

import org.junit.jupiter.api.Test;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator;
import org.testcontainers.containers.MySQLContainer;
import org.testcontainers.lifecycle.Startables;

import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;

import static com.aiworkscheduler.saga.PaymentGateway.Effect.CAPTURE;
import static com.aiworkscheduler.saga.PaymentGateway.Effect.REFUND;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class SagaDrillIT {
    private static final long AMOUNT = 2500;

    @Test
    void fixedPaymentFaultsAcrossSeparateDatabases() throws Exception {
        boolean guarded = Boolean.getBoolean("saga.lab.guarded");
        try (var orders = new MySQLContainer<>("mysql:8.4.13");
             var processor = new MySQLContainer<>("mysql:8.4.13")) {
            Startables.deepStart(orders, processor).join();
            var orderSource = source(orders);
            new ResourceDatabasePopulator(new ClassPathResource("saga-schema.sql")).execute(orderSource);
            var db = JdbcClient.create(orderSource);
            var gateway = new Provider(JdbcClient.create(source(processor)));
            var now = new AtomicLong(1000);
            var saga = new PaymentSaga(orderSource, gateway, now::get);
            Flow flow = guarded ? new CoordinatedFlow(saga) : new DirectFlow(db, gateway);
            String mode = guarded ? "saga" : "direct";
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
                    if (guarded) {
                        assertAudit(saga, row.id());
                        if (row.name().equals("refund_replay_and_reorder")) {
                            assertThat(saga.audit(row.id()).stream().map(PaymentSaga.Audit::reason))
                                    .contains("DUPLICATE_RECEIPT", "STALE_RECEIPT");
                        }
                    }
                    System.out.printf("SAGA_CASE round=%d mode=%s name=%s matched=%b expected=%s state=%s balance=%d expected_balance=%d effects=%d%n",
                            round, mode, row.name(), pass, row.state(), actual, balance, row.balance(), effects);
                }
                assertThat(mismatches).isEqualTo(guarded ? 0 : 4);
            }
            if (guarded) {
                concurrentWorkers(orderSource, gateway, now);
                auditFailureRollsBackState(db, saga);
                restartScansDueOrders(orderSource, gateway, now);
                queuedRecoveryHonorsLimitAndStableTieOrder(saga, gateway);
                refundRetryIsDueAtTheExactDeadline(saga, gateway, now);
                invalidReplayAndRefundLeaveStateAuditAndLedgerIntact(saga, gateway);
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
        assertThat(gateway.attempts(retry, REFUND)).isEqualTo(1);
        flow.step(retry);
        assertThat(gateway.attempts(retry, REFUND)).isEqualTo(1);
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

    private static void assertAudit(PaymentSaga saga, UUID id) {
        var audit = saga.audit(id);
        assertThat(audit).isNotEmpty();
        assertThat(audit.getFirst().before()).isNull();
        for (int i = 1; i < audit.size(); i++) {
            assertThat(audit.get(i).before()).isEqualTo(audit.get(i - 1).after());
            assertThat(audit.get(i).occurredAt()).isGreaterThanOrEqualTo(audit.get(i - 1).occurredAt());
            assertThat(audit.get(i).providerVersion()).isGreaterThanOrEqualTo(audit.get(i - 1).providerVersion());
        }
        assertThat(audit.getLast().after()).isEqualTo(saga.state(id));
    }

    private static void concurrentWorkers(DriverManagerDataSource source, Provider provider, AtomicLong now) throws Exception {
        var id = UUID.randomUUID();
        var reachedProvider = new CyclicBarrier(2);
        PaymentGateway duplicate = new PaymentGateway() {
            @Override public Receipt perform(UUID order, long amount, Effect effect) {
                try {
                    reachedProvider.await(10, TimeUnit.SECONDS);
                } catch (InterruptedException stopped) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(stopped);
                } catch (Exception failed) {
                    throw new IllegalStateException(failed);
                }
                return provider.perform(order, amount, effect);
            }
            @Override public Optional<Receipt> latest(UUID order) { return provider.latest(order); }
        };
        var left = new PaymentSaga(source, duplicate, now::get);
        var right = new PaymentSaga(source, duplicate, now::get);
        left.open(id, AMOUNT);
        try (var workers = Executors.newFixedThreadPool(2)) {
            var a = workers.submit(() -> left.step(id));
            var b = workers.submit(() -> right.step(id));
            a.get(15, TimeUnit.SECONDS);
            b.get(15, TimeUnit.SECONDS);
        }
        var restarted = new PaymentSaga(source, provider, now::get);
        assertThat(restarted.state(id)).isEqualTo(PaymentSaga.State.CAPTURED);
        restarted.open(id, AMOUNT);
        assertThatThrownBy(() -> restarted.receive(new PaymentGateway.Receipt(id, AMOUNT + 1, REFUND)))
                .isInstanceOf(IllegalArgumentException.class);
        assertThat(provider.operations(id)).isEqualTo(1);
        assertThat(provider.attempts(id, CAPTURE)).isEqualTo(2);
        assertThat(provider.balance(id)).isEqualTo(AMOUNT);
        assertAudit(restarted, id);
        assertThat(restarted.audit(id).stream().map(PaymentSaga.Audit::reason)).contains("DUPLICATE_RECEIPT");
        System.out.println("SAGA_CONCURRENT capture_calls=2 ledger_effects=1 restart_state=CAPTURED rejected_amount=1");
    }

    private static void auditFailureRollsBackState(JdbcClient db, PaymentSaga saga) {
        var id = UUID.randomUUID();
        saga.open(id, AMOUNT);
        db.sql("RENAME TABLE saga_audit TO lab_audit_paused").update();
        try {
            assertThatThrownBy(() -> saga.cancel(id)).isInstanceOf(org.springframework.dao.DataAccessException.class);
            assertThat(saga.state(id)).isEqualTo(PaymentSaga.State.PENDING_CAPTURE);
        } finally {
            db.sql("RENAME TABLE lab_audit_paused TO saga_audit").update();
        }
        assertThat(saga.audit(id)).hasSize(1);
        saga.cancel(id);
        assertAudit(saga, id);
        assertThat(saga.state(id)).isEqualTo(PaymentSaga.State.CANCELLED);
        System.out.println("SAGA_AUDIT failed_write_rolled_back_state=1 transitions_after_retry=2");
    }

    private static void restartScansDueOrders(DriverManagerDataSource source, Provider provider, AtomicLong now) {
        var first = new PaymentSaga(source, provider, now::get);
        var id = UUID.randomUUID();
        first.open(id, AMOUNT);
        provider.fault = Fault.CAPTURE_RESPONSE;
        first.step(id);
        assertThat(first.state(id)).isEqualTo(PaymentSaga.State.CAPTURE_IN_FLIGHT);
        var restarted = new PaymentSaga(source, provider, now::get);
        assertThat(restarted.reconcileDue(10)).isZero();
        now.addAndGet(3);
        assertThat(restarted.reconcileDue(10)).isEqualTo(1);
        assertThat(restarted.state(id)).isEqualTo(PaymentSaga.State.CAPTURED);
        assertThat(provider.attempts(id, CAPTURE)).isEqualTo(1);
        assertThat(restarted.audit(id).stream().map(PaymentSaga.Audit::reason)).contains("RECONCILED_CAPTURE");
        System.out.println("SAGA_RESTART premature=0 due=1 additional_captures=0");
    }

    private static void queuedRecoveryHonorsLimitAndStableTieOrder(PaymentSaga saga, Provider provider) {
        var first = new UUID(0, 1);
        var second = new UUID(0, 2);
        var third = new UUID(0, 3);
        for (var id : List.of(third, first, second)) saga.open(id, AMOUNT);

        assertThat(saga.reconcileDue(2)).as("only two queued orders fit in the first batch").isEqualTo(2);
        assertThat(saga.state(first)).isEqualTo(PaymentSaga.State.CAPTURED);
        assertThat(saga.state(second)).isEqualTo(PaymentSaga.State.CAPTURED);
        assertThat(saga.state(third)).isEqualTo(PaymentSaga.State.PENDING_CAPTURE);
        assertThat(provider.operations(third)).isZero();

        assertThat(saga.reconcileDue(1)).isEqualTo(1);
        assertThat(saga.reconcileDue(1)).isZero();
        for (var id : List.of(first, second, third)) {
            assertThat(saga.state(id)).isEqualTo(PaymentSaga.State.CAPTURED);
            assertThat(provider.operations(id)).isEqualTo(1);
            assertThat(provider.balance(id)).isEqualTo(AMOUNT);
            assertThat(saga.audit(id).stream().map(PaymentSaga.Audit::reason))
                    .containsExactly("OPENED", "CAPTURE_CLAIMED", "RECEIVED_CAPTURE");
            assertAudit(saga, id);
        }
        System.out.println("SAGA_BATCH first=2 second=1 remaining=0 applied_capture_once=3");
    }

    private static void refundRetryIsDueAtTheExactDeadline(PaymentSaga saga, Provider provider, AtomicLong now) {
        var id = UUID.randomUUID();
        saga.open(id, AMOUNT);
        saga.step(id);
        saga.cancel(id);
        provider.fault = Fault.REFUND_TRANSIENT;
        saga.step(id);

        now.incrementAndGet();
        assertThat(saga.reconcileDue(10)).isZero();
        assertThat(saga.state(id)).isEqualTo(PaymentSaga.State.REFUND_PENDING);
        assertThat(provider.attempts(id, REFUND)).isEqualTo(1);
        now.incrementAndGet();
        assertThat(saga.reconcileDue(10)).as("retry_at == now is due").isEqualTo(1);
        assertThat(saga.state(id)).isEqualTo(PaymentSaga.State.REFUNDED);
        assertThat(provider.attempts(id, REFUND)).isEqualTo(2);
        assertThat(provider.operations(id)).isEqualTo(2);
        assertThat(provider.balance(id)).isZero();
        assertThat(saga.audit(id).stream().map(PaymentSaga.Audit::reason)).contains("UNCERTAIN_REFUND", "RECEIVED_REFUND");
        assertAudit(saga, id);
        System.out.println("SAGA_RETRY_BOUNDARY premature=0 exactly_due=1 ledger_balance=0");
    }

    private static void invalidReplayAndRefundLeaveStateAuditAndLedgerIntact(PaymentSaga saga, Provider provider) {
        var id = UUID.randomUUID();
        saga.open(id, AMOUNT);
        saga.open(id, AMOUNT);
        var opened = saga.audit(id);
        assertThat(opened).hasSize(1);
        assertThatThrownBy(() -> saga.open(id, AMOUNT + 1)).isInstanceOf(IllegalArgumentException.class);
        assertThat(saga.audit(id)).isEqualTo(opened);
        assertThat(provider.operations(id)).isZero();
        saga.step(id);

        var captured = saga.audit(id);
        assertThatThrownBy(() -> saga.receive(new PaymentGateway.Receipt(id, AMOUNT, REFUND)))
                .isInstanceOf(IllegalStateException.class);
        assertThat(saga.state(id)).isEqualTo(PaymentSaga.State.CAPTURED);
        assertThat(saga.audit(id)).isEqualTo(captured);
        assertThat(provider.operations(id)).isEqualTo(1);
        assertThat(provider.balance(id)).isEqualTo(AMOUNT);
        saga.cancel(id);
        saga.step(id);
        assertThat(saga.state(id)).isEqualTo(PaymentSaga.State.REFUNDED);
        assertThat(provider.balance(id)).isZero();
        assertThat(provider.operations(id)).isEqualTo(2);
        assertAudit(saga, id);
        System.out.println("SAGA_REPLAY_CONTRACT changed_amount_rejected=1 refund_without_cancel_rejected=1");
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

    private record CoordinatedFlow(PaymentSaga saga) implements Flow {
        public void open(UUID id, long amount) { saga.open(id, amount); }
        public void step(UUID id) { saga.step(id); }
        public void cancel(UUID id) { saga.cancel(id); }
        public void receive(PaymentGateway.Receipt receipt) { saga.receive(receipt); }
        public void reconcile(UUID id) { saga.reconcile(id); }
        public String state(UUID id) { return saga.state(id).name(); }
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
        private final Map<String, AtomicInteger> calls = new ConcurrentHashMap<>();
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
            calls.computeIfAbsent(id + ":" + effect, key -> new AtomicInteger()).incrementAndGet();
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
        int attempts(UUID id, Effect effect) {
            var count = calls.get(id + ":" + effect);
            return count == null ? 0 : count.get();
        }
    }
}
