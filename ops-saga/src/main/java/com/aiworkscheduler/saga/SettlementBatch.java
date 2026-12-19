package com.aiworkscheduler.saga;

import java.time.Instant;
import java.util.List;
import java.util.Objects;
import java.util.UUID;

public record SettlementBatch(Instant completeBefore, List<Line> lines) {
    public SettlementBatch {
        Objects.requireNonNull(completeBefore);
        lines = List.copyOf(lines);
    }

    public record Line(UUID order, PaymentGateway.Effect effect, String currency, long minorUnits,
                       String reference, Instant occurredAt) {
        public Line {
            Objects.requireNonNull(order);
            Objects.requireNonNull(effect);
            Objects.requireNonNull(occurredAt);
            if (currency == null || !List.of("KRW", "USD", "EUR").contains(currency) || minorUnits < 1
                    || reference == null || !reference.matches("[a-zA-Z0-9_-]{1,64}")) {
                throw new IllegalArgumentException("Invalid settlement line");
            }
        }
    }
}
