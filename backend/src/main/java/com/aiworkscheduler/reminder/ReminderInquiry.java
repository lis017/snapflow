package com.aiworkscheduler.reminder;

import com.aiworkscheduler.account.AccountPrincipal;
import com.aiworkscheduler.campaign.Campaign;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

import java.time.Clock;
import java.time.Instant;
import java.time.LocalDate;
import java.util.List;

@RestController
class ReminderInquiry {
    private final JdbcClient jdbc;
    private final Clock clock;

    ReminderInquiry(JdbcClient jdbc, Clock clock) {
        this.jdbc = jdbc;
        this.clock = clock;
    }

    @GetMapping("/api/campaigns/{id}/reminder-diagnosis/{kind}")
    Diagnosis diagnose(@AuthenticationPrincipal AccountPrincipal owner, @PathVariable long id,
                       @PathVariable ReminderPolicy.Kind kind) {
        return read(owner.id(), id, kind);
    }

    Diagnosis read(long owner, long id, ReminderPolicy.Kind kind) {
        String dateColumn = switch (kind) {
            case VISIT -> "c.visit_date";
            case REVIEW -> "c.review_due_date";
            case REAPPLY -> "c.reapply_date";
        };
        var evidence = jdbc.sql("""
                SELECT c.status, %1$s AS event_date, u.email_reminders, r.state, r.last_outcome,
                       r.attempts, r.scheduled_at, r.next_attempt_at, r.delivery_claim_until
                FROM campaign c
                JOIN app_user u ON u.id = c.owner_id
                LEFT JOIN email_reminder r ON r.campaign_id = c.id AND r.kind = :kind AND r.event_date = %1$s
                WHERE c.id = :id AND c.owner_id = :owner
                """.formatted(dateColumn))
                .param("kind", kind.name()).param("id", id).param("owner", owner)
                .query((row, index) -> new Evidence(Campaign.Status.valueOf(row.getString("status")),
                        row.getObject("event_date", LocalDate.class), row.getBoolean("email_reminders"),
                        row.getString("state"), row.getString("last_outcome"), row.getObject("attempts", Integer.class),
                        row.getObject("scheduled_at", Long.class), row.getObject("next_attempt_at", Long.class),
                        row.getObject("delivery_claim_until", Long.class)))
                .optional().orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
        return interpret(kind, evidence, clock.instant().getEpochSecond());
    }

    static Diagnosis interpret(ReminderPolicy.Kind kind, Evidence evidence, long now) {
        if ("SENT".equals(evidence.state())) return answer(evidence, Finding.ACCEPTED);
        if ("FAILED".equals(evidence.state())) {
            var cause = switch (evidence.lastOutcome() == null ? "" : evidence.lastOutcome()) {
                case "PROVIDER_REJECTED" -> Finding.PROVIDER_REJECTED;
                case "RECIPIENT_BLOCKED" -> Finding.RECIPIENT_BLOCKED;
                case "RETRY_EXHAUSTED" -> Finding.RETRY_EXHAUSTED;
                case "EXPIRED" -> Finding.EXPIRED;
                default -> Finding.FAILURE_UNKNOWN;
            };
            return answer(evidence, cause);
        }
        if (!evidence.enabled()) return answer(evidence, Finding.PREFERENCE_OFF);
        if (ReminderPolicy.completed(kind, evidence.status())) return answer(evidence, Finding.ALREADY_COMPLETED);
        if (evidence.eventDate() == null) return answer(evidence, Finding.DATE_MISSING);
        if (evidence.scheduledAt() == null || !"PENDING".equals(evidence.state())) {
            return answer(evidence, Finding.RESERVATION_UNKNOWN);
        }
        if (evidence.nextAttemptAt().equals(evidence.claimUntil())) {
            return answer(evidence, now < evidence.claimUntil() ? Finding.DELIVERY_CLAIMED : Finding.DELIVERY_UNCONFIRMED);
        }
        if (now >= evidence.scheduledAt() + ReminderPolicy.DELIVERY_WINDOW) return answer(evidence, Finding.EXPIRED);
        if (evidence.nextAttemptAt() > now) {
            return answer(evidence, "PROVIDER_RETRY".equals(evidence.lastOutcome()) ? Finding.RETRY_DUE : Finding.SCHEDULED);
        }
        return answer(evidence, Finding.DUE_UNKNOWN);
    }

    private static Diagnosis answer(Evidence evidence, Finding finding) {
        var status = switch (finding) {
            case FAILURE_UNKNOWN, RESERVATION_UNKNOWN, DUE_UNKNOWN, DELIVERY_UNCONFIRMED -> "UNCONFIRMED";
            default -> "OBSERVED";
        };
        var checks = switch (finding) {
            case FAILURE_UNKNOWN, DELIVERY_UNCONFIRMED -> List.of(Check.PROVIDER_LOG, Check.SCHEDULER_HEALTH);
            case DUE_UNKNOWN -> List.of(Check.SCHEDULER_HEALTH, Check.PROVIDER_LOG);
            case RESERVATION_UNKNOWN -> List.of(Check.SCHEDULE_CHANGE, Check.SCHEDULER_HEALTH);
            default -> List.<Check>of();
        };
        var facts = new Facts(evidence.eventDate(), evidence.state(), evidence.attempts(),
                evidence.scheduledAt() == null ? null : Instant.ofEpochSecond(evidence.scheduledAt()),
                finding == Finding.SCHEDULED || finding == Finding.RETRY_DUE
                        ? Instant.ofEpochSecond(evidence.nextAttemptAt()) : null);
        return new Diagnosis(status, finding, finding.message, facts, checks);
    }

    enum Finding {
        ACCEPTED("메일 공급자가 발송 요청을 수락했습니다. 받은편지함 도착 여부는 확인되지 않습니다."),
        PROVIDER_REJECTED("메일 공급자가 발송을 거절했습니다."),
        RECIPIENT_BLOCKED("발송 시점에 수신 허용 조건을 충족하지 못했습니다."),
        RETRY_EXHAUSTED("재시도 횟수 또는 발송 가능 시간이 소진됐습니다."),
        EXPIRED("알림 발송 가능 시간이 지났습니다."),
        PREFERENCE_OFF("계정의 이메일 알림이 현재 꺼져 있습니다."),
        ALREADY_COMPLETED("현재 완료 상태에서는 이 알림을 예약하지 않습니다."),
        DATE_MISSING("이 알림에 필요한 일정 날짜가 없습니다."),
        SCHEDULED("아직 다음 발송 예정 시각이 되지 않았습니다."),
        RETRY_DUE("메일 공급자가 재시도를 요청했고 다음 시도를 기다리고 있습니다."),
        DELIVERY_CLAIMED("발송 작업을 처리 중이며 메일 공급자의 수락 여부는 아직 확인되지 않았습니다."),
        DELIVERY_UNCONFIRMED("발송 작업의 처리 시간이 지났으며 메일 공급자의 수락 여부는 확인되지 않았습니다."),
        FAILURE_UNKNOWN("발송 실패 기록은 있지만 세부 원인은 확인되지 않습니다."),
        RESERVATION_UNKNOWN("현재 일정에 해당하는 발송 예약을 확인할 수 없습니다."),
        DUE_UNKNOWN("예약 시각이 지났지만 발송이 지연된 원인은 확인되지 않습니다.");

        final String message;
        Finding(String message) { this.message = message; }
    }

    enum Check { PROVIDER_LOG, SCHEDULER_HEALTH, SCHEDULE_CHANGE }

    record Evidence(Campaign.Status status, LocalDate eventDate, boolean enabled, String state,
                    String lastOutcome, Integer attempts, Long scheduledAt, Long nextAttemptAt, Long claimUntil) {}
    record Facts(LocalDate eventDate, String reservationState, Integer attempts, Instant scheduledAt, Instant nextAttemptAt) {}
    record Diagnosis(String verdict, Finding finding, String message, Facts evidence, List<Check> nextChecks) {}
}
