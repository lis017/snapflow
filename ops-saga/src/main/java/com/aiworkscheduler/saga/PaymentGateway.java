package com.aiworkscheduler.saga;

import java.util.Optional;
import java.util.Objects;
import java.util.UUID;

public interface PaymentGateway {
    enum Effect { CAPTURE, REFUND }

    record Receipt(UUID order, long amount, Effect effect) {
        public Receipt {
            Objects.requireNonNull(order);
            Objects.requireNonNull(effect);
            if (amount <= 0) throw new IllegalArgumentException("A positive receipt amount is required");
        }
        public int version() { return effect == Effect.CAPTURE ? 1 : 2; }
    }

    // The order ID and effect together are the durable idempotency key.
    Receipt perform(UUID order, long amount, Effect effect);
    Optional<Receipt> latest(UUID order);

    final class UncertainResult extends RuntimeException {}
}
