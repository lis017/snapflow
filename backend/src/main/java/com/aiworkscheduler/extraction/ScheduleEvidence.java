package com.aiworkscheduler.extraction;

import java.time.LocalDate;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Pattern;

/** A text span can be a date without being evidence of the requested schedule relationship. */
record ScheduleEvidence(List<Claim> claims) {
    enum Role { VISIT, REVIEW_DEADLINE, REAPPLY_ELIGIBILITY, OTHER }
    record Claim(Role role, String quote, String date, int from, int to) {}
    private record Label(Role role, int end, boolean announcement) {}

    private static final String DATE = "([0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{4}년\\h*[0-9]{1,2}월\\h*[0-9]{1,2}일|오늘|내일|모레)(?![0-9-])";
    private static final Pattern EXPLICIT = Pattern.compile(
            "(?<![\\p{L}\\p{N}_])(방문 예정일|방문일|리뷰 마감(?:일)?|재지원 가능일|예약 마감(?:일)?|(?:선정|당첨)\\h*발표일|선정일|게시일)"
                    + "\\h*(?:[:：은는이가]\\h*)?(?:\\R\\h*)?" + DATE);
    private static final Pattern ALTERNATIVE = Pattern.compile("\\h*(?:또는|혹은|/|~|,)\\h*" + DATE);
    private static final Pattern VISIT_INSTRUCTION = Pattern.compile("(?<![0-9-])" + DATE
            + "\\h*에(?:는|만)?\\h*(?:(?:꼭|반드시)\\h*)?방문(?:해\\h*주세요|하세요|하십시오)(?=\\h*(?:[.!?。\\r\\n]|$))");
    private static final Pattern REVIEW_BY = Pattern.compile("(?<![0-9-])" + DATE
            + "까지\\h*(?:리뷰|후기)(?:를|을)?\\h*(?:작성|제출|등록)");

    static ScheduleEvidence from(String source, LocalDate reference) {
        if (source == null) return new ScheduleEvidence(List.of());
        var claims = new ArrayList<Claim>();
        var labels = new ArrayList<Label>();
        var matches = EXPLICIT.matcher(source);
        while (matches.find()) {
            String label = matches.group(1);
            Role role = role(label);
            add(claims, source, role, matches.start(2), matches.end(2), reference);
            labels.add(new Label(role, matches.end(), label.endsWith("발표일")));
        }
        var review = REVIEW_BY.matcher(source);
        while (review.find()) {
            int from = review.start(1);
            int to = review.end(1);
            // A prose claim needs its own source occurrence, not a date already claimed by another label.
            if (!overlaps(claims, from, to)) {
                add(claims, source, Role.REVIEW_DEADLINE, from, to, reference);
            }
        }
        for (Label label : labels) {
            var alternative = ALTERNATIVE.matcher(source).region(label.end(), source.length());
            boolean commaInList = false;
            while (alternative.lookingAt() && !overlaps(claims, alternative.start(1), alternative.end(1))) {
                int from = alternative.start(1);
                int to = alternative.end(1);
                boolean comma = source.substring(alternative.start(), from).strip().equals(",");
                // A preceding comma can make the boundary between two date lists ambiguous.
                if (label.announcement() && comma && !commaInList
                        && VISIT_INSTRUCTION.matcher(source).region(from, source.length()).lookingAt()) {
                    add(claims, source, Role.VISIT, from, to, reference);
                    break;
                }
                add(claims, source, label.role(), from, to, reference);
                commaInList |= comma;
                alternative.region(alternative.end(), source.length());
            }
        }
        return new ScheduleEvidence(List.copyOf(claims));
    }

    private static boolean overlaps(List<Claim> claims, int from, int to) {
        return claims.stream().anyMatch(claim -> claim.from() < to && claim.to() > from);
    }

    private static void add(List<Claim> claims, String source, Role role, int from, int to, LocalDate reference) {
        String quote = source.substring(from, to);
        String date = DraftDates.canonical(quote, reference);
        if (date != null) claims.add(new Claim(role, quote, date, from, to));
    }

    boolean supports(Role requested, String quote) {
        List<Claim> candidates = claims.stream().filter(claim -> claim.role() == requested).toList();
        if (!candidates.isEmpty()) {
            return candidates.stream().map(Claim::date).distinct().count() == 1
                    && candidates.stream().anyMatch(claim -> claim.quote().equals(quote));
        }
        // Unlabeled prose keeps the existing draft behavior. A known different role cannot support this field.
        return claims.stream().noneMatch(claim -> claim.quote().equals(quote));
    }

    private static Role role(String label) {
        return switch (label) {
            case "방문 예정일", "방문일" -> Role.VISIT;
            case "리뷰 마감", "리뷰 마감일" -> Role.REVIEW_DEADLINE;
            case "재지원 가능일" -> Role.REAPPLY_ELIGIBILITY;
            default -> Role.OTHER;
        };
    }
}
