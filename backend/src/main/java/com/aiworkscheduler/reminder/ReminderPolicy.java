package com.aiworkscheduler.reminder;

import com.aiworkscheduler.campaign.Campaign;

import java.time.Duration;
import java.time.LocalDate;
import java.util.List;

final class ReminderPolicy {
    static final long DELIVERY_WINDOW = Duration.ofHours(12).toSeconds();

    private ReminderPolicy() {}

    static List<Rule> rules(Campaign campaign) {
        boolean visited = campaign.status() == Campaign.Status.VISITED
                || campaign.status() == Campaign.Status.REVIEW_COMPLETED;
        boolean reviewed = campaign.status() == Campaign.Status.REVIEW_COMPLETED;
        return List.of(
                new Rule(Kind.VISIT, visited ? null : campaign.visitDate(), 1),
                new Rule(Kind.REVIEW, reviewed ? null : campaign.reviewDueDate(), 1),
                new Rule(Kind.REAPPLY, campaign.reapplyDate(), 0)
        );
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
