package com.aiworkscheduler.extraction;

import jakarta.annotation.PreDestroy;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.OffsetDateTime;
import java.time.ZoneId;
import java.time.ZonedDateTime;
import java.util.List;
import java.util.TreeMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Future;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.SynchronousQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

@Component
class ReservationSlots {
    private static final Duration MAX_AGE = Duration.ofMinutes(1);
    private static final ZoneId SERVICE_ZONE = ZoneId.of("Asia/Seoul");
    private final Clock clock;
    private final Provider provider;
    private final ThreadPoolExecutor worker = new ThreadPoolExecutor(0, 1, 10, TimeUnit.SECONDS, new SynchronousQueue<>());

    @Autowired
    ReservationSlots(ObjectProvider<Provider> providers, @Value("${app.search-follow-up.reservation-enabled:false}") boolean enabled) {
        this(Clock.systemUTC(), enabled ? providers.getIfAvailable() : null);
    }

    ReservationSlots(Clock clock, Provider provider) {
        this.clock = clock;
        this.provider = provider;
    }

    @PreDestroy
    void close() {
        worker.shutdownNow();
    }

    Result lookup(Request request) {
        LocalDate today = LocalDate.now(clock.withZone(SERVICE_ZONE));
        if (request.date().isBefore(today) || request.date().isAfter(today.plusDays(90))) return Result.unknown("invalid_date");
        if (provider == null) return Result.unknown("unconfigured");
        if (!request.consent()) return Result.unknown("consent_required");
        Future<Snapshot> pending;
        try {
            pending = worker.submit(() -> provider.lookup(request));
        } catch (RejectedExecutionException busy) {
            return Result.unknown("unavailable");
        }
        try {
            return validate(request, pending.get(800, TimeUnit.MILLISECONDS), clock.instant());
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return Result.unknown("unavailable");
        } catch (ExecutionException | TimeoutException failure) {
            return Result.unknown("unavailable");
        } finally {
            pending.cancel(true);
        }
    }

    private static Result validate(Request request, Snapshot snapshot, Instant now) {
        if (snapshot == null || !request.equals(snapshot.request()) || snapshot.zone() == null
                || snapshot.checkedAt() == null || snapshot.checkedAt().isAfter(now)
                || !snapshot.checkedAt().isAfter(now.minus(MAX_AGE))
                || snapshot.slots() == null || snapshot.slots().size() > 50) return Result.unknown("unavailable");
        if (snapshot.slots().isEmpty()) return Result.unknown("no_slots");
        Instant freshUntil = snapshot.checkedAt().plus(MAX_AGE);
        var unique = new TreeMap<OffsetDateTime, Instant>();
        for (Slot slot : snapshot.slots()) {
            if (eligible(slot, request, snapshot.zone(), now)) {
                Instant expiry = earliest(slot.expiresAt(), freshUntil, slot.start().toInstant());
                unique.merge(slot.start().toOffsetDateTime(), expiry, (first, second) -> first.isBefore(second) ? first : second);
            }
        }
        List<VisibleSlot> available = unique.entrySet().stream()
                .map(slot -> new VisibleSlot(slot.getKey().toString(), slot.getValue().toString())).toList();
        return new Result("reservation", available.isEmpty() ? "unconfirmed" : "available",
                snapshot.zone().getId(), now.toString(), available);
    }

    private static Instant earliest(Instant first, Instant second, Instant third) {
        Instant earlier = first.isBefore(second) ? first : second;
        return earlier.isBefore(third) ? earlier : third;
    }

    private static boolean eligible(Slot slot, Request request, ZoneId zone, Instant now) {
        return slot != null && slot.publiclyBookable() && slot.start() != null && slot.expiresAt() != null
                && slot.start().getZone().equals(zone) && slot.start().toLocalDate().equals(request.date())
                && slot.start().toInstant().isAfter(now) && slot.expiresAt().isAfter(now)
                && slot.minParty() > 0 && slot.minParty() <= request.partySize() && slot.maxParty() >= request.partySize();
    }

    @FunctionalInterface
    interface Provider {
        Snapshot lookup(Request request);
    }

    record Place(String name, String address) {}
    record Request(Place place, LocalDate date, int partySize, boolean consent) {}
    record Snapshot(Request request, ZoneId zone, Instant checkedAt, List<Slot> slots) {}
    record Slot(ZonedDateTime start, Instant expiresAt, int minParty, int maxParty, boolean publiclyBookable) {}
    record VisibleSlot(String start, String expiresAt) {}
    record Result(String tool, String status, String zone, String asOf, List<VisibleSlot> slots) {
        private static Result unknown(String status) {
            return new Result("reservation", status, null, null, List.of());
        }
    }
}