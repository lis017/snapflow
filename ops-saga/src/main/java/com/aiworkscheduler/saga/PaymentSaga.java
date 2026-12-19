package com.aiworkscheduler.saga;

import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.support.JdbcTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;
import java.util.List;
import java.util.UUID;
import java.util.function.LongSupplier;

import static com.aiworkscheduler.saga.PaymentGateway.Effect.CAPTURE;
import static com.aiworkscheduler.saga.PaymentGateway.Effect.REFUND;

public final class PaymentSaga {
    public enum State { PENDING_CAPTURE, CAPTURE_IN_FLIGHT, CAPTURED, CANCELLED, REFUND_PENDING, REFUNDED }
    public record Audit(State before, State after, int providerVersion, String reason, long occurredAt) {}
    private record Order(UUID id, long amount, State state, boolean cancelled, int providerVersion, long retryAt) {}
    private record Action(Order order, PaymentGateway.Effect effect) {}

    private static final long RETRY_DELAY_SECONDS = 2;
    private final JdbcClient db;
    private final TransactionTemplate transaction;
    private final PaymentGateway payments;
    private final LongSupplier time;

    public PaymentSaga(DataSource orders, PaymentGateway payments, LongSupplier time) {
        this.db = JdbcClient.create(orders);
        this.transaction = new TransactionTemplate(new JdbcTransactionManager(orders));
        this.payments = payments;
        this.time = time;
    }

    public void open(UUID id, long amount) {
        if (amount <= 0) throw new IllegalArgumentException("A positive amount is required");
        transaction.executeWithoutResult(status -> {
            try {
                db.sql("INSERT INTO saga_order (id, amount, state) VALUES (:id,:amount,'PENDING_CAPTURE')")
                        .param("id", id.toString()).param("amount", amount).update();
            } catch (DuplicateKeyException duplicate) {
                if (load(id, true).amount() != amount) throw new IllegalArgumentException("Order amount changed");
                return;
            }
            append(id, null, State.PENDING_CAPTURE, 0, "OPENED");
        });
    }

    public State state(UUID id) {
        return load(id, false).state();
    }

    public void cancel(UUID id) {
        transaction.executeWithoutResult(status -> {
            var order = load(id, true);
            if (order.cancelled() || order.state() == State.REFUNDED) return;
            State next = switch (order.state()) {
                case PENDING_CAPTURE -> State.CANCELLED;
                case CAPTURED -> State.REFUND_PENDING;
                default -> order.state();
            };
            change(order, next, true, order.providerVersion(), 0, "CANCEL_REQUESTED");
        });
    }

    public void step(UUID id) {
        Action action = transaction.execute(status -> claim(id));
        if (action == null) return;
        try {
            // The claim is committed before contacting the independent ledger.
            var receipt = payments.perform(id, action.order().amount(), action.effect());
            if (!receipt.order().equals(id) || receipt.effect() != action.effect()) {
                throw new IllegalArgumentException("Receipt does not match the action");
            }
            receive(receipt);
        } catch (PaymentGateway.UncertainResult uncertain) {
            transaction.executeWithoutResult(status -> {
                var order = load(id, true);
                if (order.state() != action.order().state() || order.providerVersion() != action.order().providerVersion()) return;
                change(order, order.state(), order.cancelled(), order.providerVersion(),
                        time.getAsLong() + RETRY_DELAY_SECONDS, "UNCERTAIN_" + action.effect());
            });
        }
    }

    private Action claim(UUID id) {
        var order = load(id, true);
        if (order.retryAt() > time.getAsLong()) return null;
        return switch (order.state()) {
            case PENDING_CAPTURE -> new Action(change(order, State.CAPTURE_IN_FLIGHT, false, 0, 0, "CAPTURE_CLAIMED"), CAPTURE);
            case CAPTURE_IN_FLIGHT -> order.cancelled() ? null : new Action(order, CAPTURE);
            case REFUND_PENDING -> new Action(order, REFUND);
            default -> null;
        };
    }

    public void reconcile(UUID id) {
        payments.latest(id).ifPresent(receipt -> {
            if (!receipt.order().equals(id)) throw new IllegalArgumentException("Receipt does not match the order");
            apply(receipt, "RECONCILED_" + receipt.effect());
        });
    }

    public int reconcileDue(int limit) {
        if (limit < 1 || limit > 100) throw new IllegalArgumentException("Batch size must be 1–100");
        var due = db.sql("""
                SELECT id FROM saga_order WHERE state IN ('PENDING_CAPTURE','CAPTURE_IN_FLIGHT','REFUND_PENDING')
                    AND retry_at <= :now ORDER BY retry_at,id LIMIT :limit
                """).param("now", time.getAsLong()).param("limit", limit).query(String.class).list();
        for (String order : due) {
            UUID id = UUID.fromString(order);
            reconcile(id);
            step(id);
        }
        return due.size();
    }

    public void receive(PaymentGateway.Receipt receipt) {
        apply(receipt, "RECEIVED_" + receipt.effect());
    }

    private void apply(PaymentGateway.Receipt receipt, String reason) {
        transaction.executeWithoutResult(status -> {
            var order = load(receipt.order(), true);
            if (order.amount() != receipt.amount()) throw new IllegalArgumentException("Receipt amount differs from order");
            if (receipt.version() <= order.providerVersion()) {
                append(order.id(), order.state(), order.state(), order.providerVersion(),
                        receipt.version() == order.providerVersion() ? "DUPLICATE_RECEIPT" : "STALE_RECEIPT");
                return;
            }
            State next;
            if (receipt.effect() == REFUND) {
                if (!order.cancelled()) throw new IllegalStateException("Refund without cancellation intent");
                next = State.REFUNDED;
            } else {
                next = order.cancelled() ? State.REFUND_PENDING : State.CAPTURED;
            }
            change(order, next, order.cancelled(), receipt.version(), 0, reason);
        });
    }

    public List<Audit> audit(UUID id) {
        return db.sql("""
                SELECT before_state,after_state,provider_version,reason,occurred_at
                FROM saga_audit WHERE order_id=:id ORDER BY seq
                """).param("id", id.toString()).query((row, i) -> {
            var previous = row.getString("before_state");
            return new Audit(previous == null ? null : State.valueOf(previous), State.valueOf(row.getString("after_state")),
                    row.getInt("provider_version"), row.getString("reason"), row.getLong("occurred_at"));
        }).list();
    }

    private Order load(UUID id, boolean locked) {
        return db.sql("SELECT amount,state,cancelled,provider_version,retry_at FROM saga_order WHERE id=:id"
                        + (locked ? " FOR UPDATE" : ""))
                .param("id", id.toString()).query((row, i) -> new Order(id, row.getLong("amount"),
                        State.valueOf(row.getString("state")), row.getBoolean("cancelled"),
                        row.getInt("provider_version"), row.getLong("retry_at"))).single();
    }

    private Order change(Order order, State next, boolean cancelled, int version, long retryAt, String reason) {
        db.sql("""
                UPDATE saga_order SET state=:state,cancelled=:cancelled,provider_version=:version,retry_at=:retry
                WHERE id=:id
                """).param("state", next.name()).param("cancelled", cancelled).param("version", version)
                .param("retry", retryAt).param("id", order.id().toString()).update();
        append(order.id(), order.state(), next, version, reason);
        return new Order(order.id(), order.amount(), next, cancelled, version, retryAt);
    }

    private void append(UUID id, State previous, State next, int version, String reason) {
        db.sql("""
                INSERT INTO saga_audit (order_id,before_state,after_state,provider_version,reason,occurred_at)
                VALUES (:id,:previous,:next,:version,:reason,:time)
                """).param("id", id.toString()).param("previous", previous == null ? null : previous.name())
                .param("next", next.name()).param("version", version).param("reason", reason)
                .param("time", time.getAsLong()).update();
    }
}
