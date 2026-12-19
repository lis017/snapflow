package com.aiworkscheduler.ops;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.concurrent.Semaphore;
import java.util.function.Supplier;
import java.util.regex.Pattern;

@RestController
class ReminderSearchController {
    private static final Pattern TERM = Pattern.compile("[a-z]{3,32}");
    private final ElasticReminderIndex index;
    private final byte[] token;
    private final Semaphore searchSlots;

    ReminderSearchController(ElasticReminderIndex index, @Value("${app.search.token:}") String token,
                             @Value("${app.search.max-concurrent:4}") int concurrentSearches) {
        if (concurrentSearches < 1) throw new IllegalArgumentException("Search admission requires a positive limit");
        this.index = index;
        this.token = token.getBytes(StandardCharsets.UTF_8);
        this.searchSlots = new Semaphore(concurrentSearches);
    }

    @GetMapping("/livez")
    ResponseEntity<Void> live() {
        return ResponseEntity.ok().build();
    }

    @GetMapping("/readyz")
    ResponseEntity<Void> ready() {
        return index.ready() ? ResponseEntity.ok().build() : ResponseEntity.status(503).build();
    }

    @GetMapping("/operations/events")
    ResponseEntity<?> search(@RequestHeader(name = "X-Operations-Token", defaultValue = "") String authorization,
                             @RequestParam String q, @RequestParam(required = false) String kind,
                             @RequestParam(defaultValue = "20") int limit) {
        return search(authorization, q, kind, limit, 50, () -> index.search(q, kind, limit));
    }

    @GetMapping("/operations/events/snapshot")
    ResponseEntity<?> snapshot(@RequestHeader(name = "X-Operations-Token", defaultValue = "") String authorization,
                               @RequestParam String q, @RequestParam(required = false) String kind,
                               @RequestParam(defaultValue = "100") int limit) {
        return search(authorization, q, kind, limit, 300, () -> index.snapshot(q, kind, limit, 10));
    }

    private ResponseEntity<?> search(String authorization, String q, String kind, int limit, int maximum,
                                     Supplier<?> read) {
        if (token.length == 0 || !MessageDigest.isEqual(token, authorization.getBytes(StandardCharsets.UTF_8))) {
            return ResponseEntity.status(401).build();
        }
        if (!TERM.matcher(q).matches() || (kind != null && !ReminderDocument.KINDS.contains(kind)) ||
                limit < 1 || limit > maximum) return ResponseEntity.badRequest().build();
        if (!searchSlots.tryAcquire()) return unavailable();
        try {
            return ResponseEntity.ok(read.get());
        } finally {
            searchSlots.release();
        }
    }

    @ExceptionHandler(ElasticReminderIndex.SnapshotTooLarge.class)
    ResponseEntity<Void> snapshotTooLarge() {
        return ResponseEntity.status(422).build();
    }

    @ExceptionHandler(ElasticReminderIndex.Unavailable.class)
    ResponseEntity<Void> unavailable() {
        return ResponseEntity.status(503).header("Retry-After", "1").build();
    }
}
