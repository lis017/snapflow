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
import java.time.LocalTime;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Semaphore;
import java.util.function.Function;
import java.util.regex.Pattern;
import java.util.stream.IntStream;

@RestController
class OfferComparison {
    private static final Pattern COST = label("본인\\h*부담(?:금)?|자부담|추가\\h*결제(?:금액)?");
    private static final Pattern DEADLINE = label("(?:신청|지원)\\h*마감(?:일)?");
    private static final Pattern REQUIREMENT = label("(?:리뷰|참여|제출|필수)\\h*조건");
    private static final Pattern DEADLINE_TIME_LABEL = Pattern.compile("^(?:(?:신청|지원) *)?마감 *(?:시간|시각) *[:：] *");
    private static final Pattern TIME_LINE = Pattern.compile(
            "^[\\p{P}\\p{S} ]*(?:[월화수목금토일](?:요일)?[\\p{P}\\p{S} ]+)?"
                    + "(?:[0-9]{1,2} *(?:[:：] *[0-9]{2}|시)|(?:오전|오후) *[0-9]|정오|자정)");
    private static final Pattern LABEL_PREFIX = Pattern.compile("^(?:[\\p{P}\\p{S} ]|[0-9]{1,2}[.)])*");
    private static final Pattern LABEL_DECORATION = Pattern.compile("[*_~﹡﹏“”‘’ ]*");
    private static final Pattern WON = Pattern.compile("((?:[1-9][0-9]{0,2}(?:,[0-9]{3}){1,2}|[0-9]{1,9})) *원");
    private static final Pattern DATE_AND_TIME = Pattern.compile(
            "([0-9]{4})[-./]([0-9]{1,2})[-./]([0-9]{1,2})(?:[ T]([0-9]{1,2})[:：]([0-9]{2}))?");
    private static final Pattern LINES = Pattern.compile("[^\\r\\n\\x{000B}\\x{000C}\\x{0085}\\x{2028}\\x{2029}]+");
    private static final Pattern COPY_MARKS = Pattern.compile(
            "[\\p{Cf}\\x{034F}\\x{115F}\\x{1160}\\x{2800}\\x{3164}\\x{FFA0}\\x{FE00}-\\x{FE0F}]");
    private static final Pattern SPACES = Pattern.compile("[\\p{Z}\\p{Cc}\\s]+");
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
    enum State { SUPPORTED, MISSING, CONFLICT, REVIEW }
    record Evidence(String quote, int start, int end) {}
    record Fact<T>(T value, State state, List<Evidence> evidence) {}
    record Compared(int number, String name, Fact<Integer> costWon, Fact<String> deadline,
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
        if (request == null || !validator.validate(request).isEmpty() || request.offers().stream()
                .anyMatch(offer -> !substantive(offer.name()) || !substantive(offer.source()))) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
        if (!slots.tryAcquire()) return ResponseEntity.status(HttpStatus.TOO_MANY_REQUESTS)
                .header("Retry-After", "1").cacheControl(CacheControl.noStore()).build();
        try {
            var offers = IntStream.range(0, request.offers().size()).mapToObj(index -> {
                var offer = request.offers().get(index);
                return new Compared(index + 1, clean(offer.name()),
                        fact(offer.source(), COST, OfferComparison::won),
                        fact(offer.source(), DEADLINE, OfferComparison::date),
                        fact(offer.source(), REQUIREMENT, OfferComparison::requirement));
            }).toList();
            return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(new Result(offers));
        } finally {
            slots.release();
        }
    }

    private static Pattern label(String name) {
        return Pattern.compile("(?:" + name + ")");
    }

    private static String clean(String value) {
        return SPACES.matcher(COPY_MARKS.matcher(value).replaceAll("")).replaceAll(" ").strip();
    }

    private static String normalizedValue(String value) {
        return SPACES.matcher(COPY_MARKS.matcher(value).replaceAll(" ")).replaceAll(" ").strip();
    }

    private static boolean substantive(String value) {
        return clean(value).codePoints().anyMatch(point ->
                Character.isLetterOrDigit(point) || Character.getType(point) == Character.OTHER_SYMBOL);
    }

    private static Integer won(String value) {
        var match = WON.matcher(normalizedValue(value));
        return match.matches() ? Integer.valueOf(match.group(1).replace(",", "")) : null;
    }

    private static String date(String value) {
        var match = DATE_AND_TIME.matcher(normalizedValue(value));
        if (!match.matches()) return null;
        int year = Integer.parseInt(match.group(1));
        if (year < 1000) return null;
        try {
            var date = LocalDate.of(year, Integer.parseInt(match.group(2)), Integer.parseInt(match.group(3)));
            if (match.group(4) == null) return date.toString();
            var time = LocalTime.of(Integer.parseInt(match.group(4)), Integer.parseInt(match.group(5)));
            return date + " " + time;
        } catch (DateTimeException invalid) {
            return null;
        }
    }

    private static String requirement(String raw) {
        return substantive(raw) ? raw.strip() : null;
    }

    private static int firstColon(String line) {
        int ordinary = line.indexOf(':');
        int fullwidth = line.indexOf('：');
        return ordinary < 0 ? fullwidth : fullwidth < 0 ? ordinary : Math.min(ordinary, fullwidth);
    }

    private static <T> Fact<T> fact(String source, Pattern pattern, Function<String, T> normalize) {
        Map<T, Evidence> choices = new LinkedHashMap<>();
        Evidence unparsed = null;
        int lastAttachedTimeLine = -1;
        var lines = LINES.matcher(source).results().filter(line -> !clean(line.group()).isEmpty()).toList();
        for (int index = 0; index < lines.size(); index++) {
            var original = lines.get(index);
            String line = original.group();
            if (pattern == DEADLINE && index <= lastAttachedTimeLine
                    && DEADLINE_TIME_LABEL.matcher(normalizedValue(line)).lookingAt()) continue;
            int delimiter = firstColon(line);
            String label = LABEL_PREFIX.matcher(clean(delimiter < 0 ? line : line.substring(0, delimiter))).replaceFirst("");
            var known = pattern.matcher(label);
            boolean startsWithLabel = known.lookingAt();
            if (!startsWithLabel && !pattern.matcher(clean(line)).find()) continue;
            boolean exactLabel = startsWithLabel && LABEL_DECORATION.matcher(label.substring(known.end()).strip()).matches();
            String valueText = delimiter >= 0 && exactLabel ? line.substring(delimiter + 1) : "";
            String normalizedLabels = clean(valueText);
            if (COST.matcher(normalizedLabels).find() || DEADLINE.matcher(normalizedLabels).find()
                    || REQUIREMENT.matcher(normalizedLabels).find()) {
                valueText = "";
            }
            int evidenceEnd = original.end();
            if (pattern == DEADLINE) {
                String deadline = date(valueText);
                if (deadline != null) {
                    int timeSeparator = deadline.indexOf(' ');
                    String deadlineDate = timeSeparator < 0 ? deadline : deadline.substring(0, timeSeparator);
                    boolean hasTime = timeSeparator >= 0;
                    for (int followingIndex = index + 1; followingIndex < lines.size(); followingIndex++) {
                        var following = lines.get(followingIndex);
                        String nextLine = normalizedValue(following.group());
                        var timeLabel = DEADLINE_TIME_LABEL.matcher(nextLine);
                        boolean explicitTime = timeLabel.lookingAt();
                        if (!explicitTime) {
                            String nextLabel = LABEL_PREFIX.matcher(clean(following.group())).replaceFirst("");
                            if (DEADLINE.matcher(nextLabel).lookingAt()) break;
                            if (followingIndex != index + 1 || hasTime || !TIME_LINE.matcher(nextLine).lookingAt()) {
                                continue;
                            }
                        }
                        if (hasTime) {
                            T previousValue = normalize.apply(valueText);
                            var previousEvidence = new Evidence(source.substring(original.start(), evidenceEnd),
                                    original.start(), evidenceEnd);
                            if (previousValue != null) {
                                choices.putIfAbsent(previousValue, previousEvidence);
                            } else if (unparsed == null) {
                                unparsed = previousEvidence;
                            }
                        }
                        String time = explicitTime ? nextLine.substring(timeLabel.end()) : nextLine;
                        valueText = deadlineDate + " " + time;
                        evidenceEnd = following.end();
                        hasTime = true;
                        if (explicitTime) lastAttachedTimeLine = followingIndex;
                    }
                }
            }
            T value = normalize.apply(valueText);
            var evidence = new Evidence(source.substring(original.start(), evidenceEnd), original.start(), evidenceEnd);
            if (value == null) {
                if (unparsed == null) unparsed = evidence;
            } else choices.putIfAbsent(value, evidence);
        }
        if (choices.isEmpty()) return new Fact<>(null, State.MISSING, unparsed == null ? List.of() : List.of(unparsed));
        if (choices.size() == 1) {
            var only = choices.entrySet().iterator().next();
            if (unparsed != null) return new Fact<>(null, State.REVIEW, List.of(only.getValue(), unparsed));
            return new Fact<>(only.getKey(), State.SUPPORTED, List.of(only.getValue()));
        }
        return new Fact<>(null, State.CONFLICT, choices.values().stream().limit(2).toList());
    }
}
