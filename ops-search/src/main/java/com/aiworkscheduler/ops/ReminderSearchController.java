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
import java.util.regex.Pattern;

@RestController
class ReminderSearchController {
    private static final Pattern TERM = Pattern.compile("[a-z]{3,32}");
    private final ElasticReminderIndex index;
    private final byte[] token;

    ReminderSearchController(ElasticReminderIndex index, @Value("${app.search.token:}") String token) {
        this.index = index;
        this.token = token.getBytes(StandardCharsets.UTF_8);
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
        if (token.length == 0 || !MessageDigest.isEqual(token, authorization.getBytes(StandardCharsets.UTF_8))) {
            return ResponseEntity.status(401).build();
        }
        if (!TERM.matcher(q).matches() || (kind != null && !ReminderDocument.KINDS.contains(kind)) ||
                limit < 1 || limit > 50) return ResponseEntity.badRequest().build();
        return ResponseEntity.ok(index.search(q, kind, limit));
    }

    @ExceptionHandler(ElasticReminderIndex.Unavailable.class)
    ResponseEntity<Void> unavailable() {
        return ResponseEntity.status(503).build();
    }
}
