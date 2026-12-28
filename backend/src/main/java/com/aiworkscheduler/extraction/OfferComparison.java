package com.aiworkscheduler.extraction;

import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.ObjectReader;
import jakarta.validation.Valid;
import jakarta.validation.Validator;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Size;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

import java.io.IOException;
import java.io.InputStream;
import java.time.DateTimeException;
import java.time.LocalDate;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Semaphore;
import java.util.function.Function;
import java.util.regex.MatchResult;
import java.util.regex.Pattern;
import java.util.stream.IntStream;

@RestController
class OfferComparison {
    private static final Pattern COST = Pattern.compile(
            "^[\\t ]*(?:본인[\\t ]*부담(?:금)?|자부담|추가[\\t ]*결제(?:금액)?)[\\t ]*[:：][\\t ]*((?:[1-9][0-9]{0,2}(?:,[0-9]{3}){1,2}|[0-9]{1,9}))[\\t ]*원[\\t ]*$",
            Pattern.MULTILINE);
    private static final Pattern DEADLINE = Pattern.compile(
            "^[\\t ]*(?:신청|지원)[\\t ]*마감(?:일)?[\\t ]*[:：][\\t ]*([0-9]{4})[-./]([0-9]{1,2})[-./]([0-9]{1,2})[\\t ]*$",
            Pattern.MULTILINE);
    private static final Pattern REQUIREMENT = Pattern.compile(
            "^[\\t ]*(?:리뷰[\\t ]*조건|참여[\\t ]*조건|제출[\\t ]*조건|필수[\\t ]*조건)[\\t ]*[:：][\\t ]*([^\\r\\n]{1,160})$",
            Pattern.MULTILINE);
    private static final int MAX_BODY_BYTES = 64 * 1024;
    private final Semaphore slots = new Semaphore(4);
    private final Validator validator;
    private final ObjectReader reader;

    OfferComparison(Validator validator) {
        this.validator = validator;
        this.reader = new ObjectMapper().readerFor(Request.class).with(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
    }

    record Offer(@NotBlank @Size(max = 120) String name, @NotBlank @Size(max = 2400) String source) {}
    record Request(@NotNull @Size(min = 2, max = 4) List<@NotNull @Valid Offer> offers) {}
    enum State { SUPPORTED, MISSING, CONFLICT }
    record Evidence(String quote, int start, int end) {}
    record Fact<T>(T value, State state, List<Evidence> evidence) {}
    record Compared(int number, String name, Fact<Integer> costWon, Fact<LocalDate> deadline,
                    Fact<String> requirement) {}
    record Result(List<Compared> offers) {}

    @PostMapping(value = "/api/campaigns/offer-comparison", consumes = MediaType.APPLICATION_JSON_VALUE)
    ResponseEntity<Result> compare(InputStream input) throws IOException {
        byte[] body = input.readNBytes(MAX_BODY_BYTES + 1);
        if (body.length > MAX_BODY_BYTES) throw new ResponseStatusException(HttpStatus.PAYLOAD_TOO_LARGE);
        Request request;
        try {
            request = reader.readValue(body);
        } catch (IOException invalidJson) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
        if (request == null || !validator.validate(request).isEmpty()) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
        if (!slots.tryAcquire()) return ResponseEntity.status(HttpStatus.TOO_MANY_REQUESTS)
                .header("Retry-After", "1").cacheControl(CacheControl.noStore()).build();
        try {
            var offers = IntStream.range(0, request.offers().size()).mapToObj(index -> {
                var offer = request.offers().get(index);
                return new Compared(index + 1, offer.name().strip(),
                        fact(offer.source(), COST, match -> Integer.parseInt(match.group(1).replace(",", ""))),
                        fact(offer.source(), DEADLINE, OfferComparison::date),
                        fact(offer.source(), REQUIREMENT, match -> match.group(1).strip()));
            }).toList();
            return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(new Result(offers));
        } finally {
            slots.release();
        }
    }

    private static LocalDate date(MatchResult match) {
        int year = Integer.parseInt(match.group(1));
        if (year < 1000) return null;
        try {
            return LocalDate.of(year, Integer.parseInt(match.group(2)), Integer.parseInt(match.group(3)));
        } catch (DateTimeException invalid) {
            return null;
        }
    }

    private static <T> Fact<T> fact(String source, Pattern pattern, Function<MatchResult, T> normalize) {
        Map<T, Evidence> choices = new LinkedHashMap<>();
        pattern.matcher(source).results().forEach(match -> {
            T value = normalize.apply(match);
            if (value != null && !(value instanceof String text && text.isBlank())) {
                choices.putIfAbsent(value, new Evidence(match.group(), match.start(), match.end()));
            }
        });
        if (choices.isEmpty()) return new Fact<>(null, State.MISSING, List.of());
        if (choices.size() == 1) {
            var only = choices.entrySet().iterator().next();
            return new Fact<>(only.getKey(), State.SUPPORTED, List.of(only.getValue()));
        }
        return new Fact<>(null, State.CONFLICT, choices.values().stream().limit(2).toList());
    }
}
