package com.aiworkscheduler.extraction;

import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.web.util.UriComponentsBuilder;

import java.time.LocalDate;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;

@RestController
class SearchFollowUp {
    private final ReservationSlots reservations;

    SearchFollowUp(ReservationSlots reservations) {
        this.reservations = reservations;
    }

    @PostMapping("/api/campaigns/search-answer/follow-up")
    ResponseEntity<Object> followUp(@RequestBody JsonNode request) {
        requireFields(request, "tool", "arguments");
        JsonNode arguments = request.path("arguments");
        Object result = switch (text(request, "tool", 32)) {
            case "compare" -> compare(arguments);
            case "place" -> place(arguments);
            case "reservation" -> reservations.lookup(reservation(arguments));
            default -> throw badRequest();
        };
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(result);
    }

    private static Map<String, Object> compare(JsonNode arguments) {
        requireFields(arguments, "criterion", "candidates");
        String criterion = text(arguments, "criterion", 80);
        JsonNode rows = arguments.path("candidates");
        if (!rows.isArray() || rows.size() != 2) throw badRequest();
        var names = new HashSet<String>();
        var candidates = new ArrayList<Candidate>();
        for (JsonNode row : rows) {
            requireFields(row, "name", "evidence");
            String name = text(row, "name", 80);
            if (!names.add(name)) throw badRequest();
            candidates.add(new Candidate(name, text(row, "evidence", 500)));
        }
        return Map.of("tool", "compare", "criterion", criterion, "candidates", List.copyOf(candidates));
    }

    private static Map<String, Object> place(JsonNode arguments) {
        requireFields(arguments, "name", "address");
        ReservationSlots.Place place = providedPlace(arguments);
        String mapUrl = UriComponentsBuilder.fromUriString("https://map.naver.com/p/search/{query}")
                .encode().buildAndExpand(place.name() + " " + place.address()).toUriString();
        return Map.of("tool", "place", "name", place.name(), "address", place.address(), "mapUrl", mapUrl);
    }

    private static ReservationSlots.Request reservation(JsonNode arguments) {
        requireFields(arguments, "name", "address", "date", "partySize", "consent");
        JsonNode party = arguments.path("partySize");
        JsonNode consent = arguments.path("consent");
        if (!consent.isBoolean()) throw badRequest();
        if (!party.isIntegralNumber() || !party.canConvertToInt() || party.intValue() < 1 || party.intValue() > 20) {
            throw badRequest();
        }
        try {
            return new ReservationSlots.Request(providedPlace(arguments),
                    LocalDate.parse(text(arguments, "date", 10)), party.intValue(), consent.booleanValue());
        } catch (DateTimeParseException invalidDate) {
            throw badRequest();
        }
    }

    private static ReservationSlots.Place providedPlace(JsonNode arguments) {
        return new ReservationSlots.Place(text(arguments, "name", 80), text(arguments, "address", 150));
    }

    private static void requireFields(JsonNode node, String... fields) {
        if (!node.isObject() || node.size() != fields.length) throw badRequest();
        for (String field : fields) {
            if (!node.hasNonNull(field)) throw badRequest();
        }
    }

    private static String text(JsonNode node, String field, int maxLength) {
        JsonNode value = node.path(field);
        if (!value.isTextual() || value.textValue().length() > maxLength) throw badRequest();
        String normalized = value.textValue().strip();
        if (normalized.isEmpty() || normalized.codePoints().anyMatch(code ->
                Character.isISOControl(code) && code != '\n' && code != '\t')) throw badRequest();
        return normalized;
    }

    private static ResponseStatusException badRequest() {
        return new ResponseStatusException(HttpStatus.BAD_REQUEST);
    }

    record Candidate(String name, String evidence) {}
}