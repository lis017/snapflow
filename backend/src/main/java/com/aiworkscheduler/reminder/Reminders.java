package com.aiworkscheduler.reminder;

import com.aiworkscheduler.campaign.Campaign;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

import java.time.Clock;
import java.time.LocalTime;
import java.time.ZoneId;

@Service
@Transactional(propagation = Propagation.MANDATORY)
public class Reminders {

    private static final ZoneId SEOUL = ZoneId.of("Asia/Seoul");
    private static final LocalTime SEND_TIME = LocalTime.of(9, 0);

    private final JdbcClient jdbc;
    private final ReminderJobs jobs;
    private final Clock clock;

    Reminders(JdbcClient jdbc, ReminderJobs jobs, Clock clock) {
        this.jdbc = jdbc;
        this.jobs = jobs;
        this.clock = clock;
    }

    public boolean lockPreference(long owner) {
        return jdbc.sql("SELECT email_reminders FROM app_user WHERE id = :owner FOR UPDATE")
                .param("owner", owner).query(Boolean.class).optional()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.UNAUTHORIZED));
    }

    public void setPreference(long owner, boolean enabled) {
        jdbc.sql("UPDATE app_user SET email_reminders = :enabled WHERE id = :owner")
                .param("enabled", enabled).param("owner", owner).update();
        if (!enabled) jobs.cancelAccount(owner);
    }

    public void onSave(String email, Campaign campaign, boolean enabled) {
        if (!enabled) return;
        long now = clock.instant().getEpochSecond();
        for (var rule : ReminderPolicy.rules(campaign)) {
            long due = rule.date() == null ? 0
                    : rule.date().minusDays(rule.daysBefore()).atTime(SEND_TIME).atZone(SEOUL).toEpochSecond();
            boolean schedulable = rule.date() != null && now < due + ReminderPolicy.DELIVERY_WINDOW;
            jobs.reconcile(campaign.id(), campaign.name(), email, rule.kind(), schedulable ? rule.date() : null, due);
        }
    }
}
