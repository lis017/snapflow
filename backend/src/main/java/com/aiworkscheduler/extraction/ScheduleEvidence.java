package com.aiworkscheduler.extraction;

import java.time.LocalDate;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Pattern;

/** A text span can be a date without being evidence of the requested schedule relationship. */
record ScheduleEvidence(List<Claim> claims) {
    enum Role { VISIT, REVIEW_DEADLINE, REAPPLY_ELIGIBILITY, OTHER }
    record Claim(Role role, String quote, String date) {}

    private static final Pattern EXPLICIT = Pattern.compile(
            "(?<![\\p{L}\\p{N}_])(방문 예정일|방문일|리뷰 마감(?:일)?|재지원 가능일|예약 마감(?:일)?|선정일|게시일)"
                    + "\\h*(?:[:：은는이가]\\h*)?"
                    + "([0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{4}년\\h*[0-9]{1,2}월\\h*[0-9]{1,2}일|오늘|내일|모레)(?![0-9-])");

    static ScheduleEvidence from(String source, LocalDate reference) {
        if (source == null) return new ScheduleEvidence(List.of());
        var claims = new ArrayList<Claim>();
        var matches = EXPLICIT.matcher(source);
        while (matches.find()) {
            String quote = matches.group(2);
            String date = DraftDates.canonical(quote, reference);
            if (date != null) claims.add(new Claim(role(matches.group(1)), quote, date));
        }
        return new ScheduleEvidence(List.copyOf(claims));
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
