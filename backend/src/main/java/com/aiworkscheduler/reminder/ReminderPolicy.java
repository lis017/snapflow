package com.aiworkscheduler.reminder;

import com.aiworkscheduler.campaign.Campaign;

import java.time.Duration;
import java.time.LocalDate;
import java.util.List;

final class ReminderPolicy {
    static final long DELIVERY_WINDOW = Duration.ofHours(12).toSeconds();

    private ReminderPolicy() {}

    static List<Rule> rules(Campaign campaign) {
        return List.of(
                new Rule(Kind.VISIT, completed(Kind.VISIT, campaign.status()) ? null : campaign.visitDate(), 1),
                new Rule(Kind.REVIEW, completed(Kind.REVIEW, campaign.status()) ? null : campaign.reviewDueDate(), 1),
                new Rule(Kind.REAPPLY, campaign.reapplyDate(), 0)
        );
    }

    static boolean completed(Kind kind, Campaign.Status status) {
        return switch (kind) {
            case VISIT -> status == Campaign.Status.VISITED || status == Campaign.Status.REVIEW_COMPLETED;
            case REVIEW -> status == Campaign.Status.REVIEW_COMPLETED;
            case REAPPLY -> false;
        };
    }

    enum Kind {
        VISIT("방문일"), REVIEW("리뷰 마감일"), REAPPLY("재지원 가능일");

        final String label;

        Kind(String label) {
            this.label = label;
        }
    }

    record Rule(Kind kind, LocalDate date, int daysBefore) {}
}
