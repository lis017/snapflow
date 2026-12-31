package com.aiworkscheduler.extraction;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;

import java.time.LocalDate;
import java.util.Arrays;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;

class DateRoleReplayTests {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final LocalDate REFERENCE = LocalDate.of(2026, 12, 23);
    private static final String A = "2026-12-24";
    private static final String B = "2026-12-26";

    record Case(String id, String source, String[] proposed, String[] before, String[] expected) {}

    @Test
    void theSameEvidenceMustSupportTheSameDomainRole() {
        boolean baseline = Boolean.getBoolean("role.gate.baseline");
        var cases = List.of(
                row("correct", "방문일: " + A + ", 리뷰 마감은 " + B + "입니다.", triple(A, B, null), triple(A, B, null)),
                row("swapped", "방문일: " + A + ", 리뷰 마감일: " + B, triple(B, A, null), triple(null, null, null)),
                row("same-day", "방문일: " + A + "\n리뷰 마감일: " + A, triple(A, A, null), triple(A, A, null)),
                row("same-day-prose", "방문일: " + A + ". " + A + "까지 리뷰를 작성해 주세요.", triple(A, A, null), triple(A, A, null)),
                row("same-day-comma", "방문일: " + A + ", " + A + "까지 리뷰를 작성해 주세요.", triple(A, A, null), triple(A, A, null)),
                row("different-day-comma", "방문일: " + A + ", " + B + "까지 리뷰를 작성해 주세요.", triple(A, B, null), triple(A, B, null)),
                row("booking-deadline", "예약 마감일: " + B, triple(B, null, null), triple(null, null, null)),
                row("line-break-deadline", "예약 마감일:\n" + B, triple(B, null, null), triple(null, null, null)),
                row("conflict", "방문일: " + A + "\n방문 예정일: " + B, triple(A, null, null), triple(null, null, null)),
                row("alternative", "방문일: " + A + " 또는 " + B, triple(A, null, null), triple(null, null, null)),
                row("comma-alternative", "방문일: " + A + ", " + B, triple(A, null, null), triple(null, null, null)),
                row("announcement-slash-alternative", "선정 발표일: " + A + " / " + B, triple(B, null, null), triple(null, null, null)),
                row("visit-after-announcement-list", "선정 발표일: 2026-12-23 또는 " + A + ", " + B + "에 방문해 주세요.",
                        triple(B, null, null), triple(B, null, null)),
                row("visit-prohibition-after-announcement", "선정 발표일: " + A + ", " + B + "에 방문하시면 안 됩니다.",
                        triple(B, null, null), triple(null, null, null)),
                row("repeat", "방문일: " + A + "\n방문 예정일: " + A, triple(A, null, null), triple(A, null, null)),
                row("unlabeled", "가상 안내를 확인해 주세요. " + A, triple(A, null, null), triple(A, null, null)),
                row("screenshot", null, triple(B, A, null), triple(B, A, null)),
                row("relative", "방문일은 내일입니다.", triple("내일", null, null), triple(A, null, null)),
                row("reapply-vs-publication", "게시일: " + A + " / 재지원 가능일: " + B, triple(null, null, A), triple(null, null, null))
        );
        for (var item : cases) {
            var result = JSON.createObjectNode();
            for (var name : Draft.FIELDS) field(result, name, null, null);
            for (int i = 0; i < 3; i++) {
                String evidence = item.proposed[i];
                field(result, Draft.FIELDS.get(i + 2), "내일".equals(evidence) ? A : evidence, evidence);
            }
            var draft = Draft.from(result, item.source, REFERENCE);
            var actual = triple(draft.visitDate().value(), draft.reviewDueDate().value(), draft.reapplyDate().value());
            assertEquals(Arrays.asList(baseline ? item.before : item.expected), Arrays.asList(actual), item.id);
            int errors = 0;
            for (int i = 0; i < 3; i++) if (!java.util.Objects.equals(actual[i], item.expected[i])) errors++;
            System.out.printf("DATE_ROLE_REPLAY %s %s wrong_fields=%d%n", baseline ? "baseline" : "guarded", item.id, errors);
        }
    }

    private static Case row(String id, String source, String[] proposed, String[] expected) {
        var before = Arrays.stream(proposed).map(value -> "내일".equals(value) ? A : value).toArray(String[]::new);
        return new Case(id, source, proposed, before, expected);
    }

    private static String[] triple(String visit, String review, String reapply) {
        return new String[]{visit, review, reapply};
    }

    private static void field(ObjectNode result, String name, String value, String evidence) {
        result.putObject(name).put("value", value).put("evidence", evidence);
    }
}
