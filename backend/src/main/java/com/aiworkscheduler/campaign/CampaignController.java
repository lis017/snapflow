package com.aiworkscheduler.campaign;

import com.aiworkscheduler.reminder.Reminders;
import com.aiworkscheduler.account.AccountPrincipal;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotNull;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

import java.time.LocalDate;
import java.time.YearMonth;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.Semaphore;

@RestController
@RequestMapping("/api/campaigns")
class CampaignController {

    private final CampaignStore store;
    private final Reminders reminders;
    private final CampaignAudit audit;
    private final DraftConfirmationMetrics draftMetrics;
    private final Semaphore statisticsSlots;

    CampaignController(CampaignStore store, Reminders reminders, CampaignAudit audit,
                       DraftConfirmationMetrics draftMetrics,
                       @Value("${app.campaign.statistics.max-concurrent-queries:3}") int statisticsConcurrency) {
        if (statisticsConcurrency < 1) throw new IllegalArgumentException("Statistics concurrency must be positive");
        this.statisticsSlots = new Semaphore(statisticsConcurrency);
        this.store = store;
        this.reminders = reminders;
        this.audit = audit;
        this.draftMetrics = draftMetrics;
    }

    @GetMapping
    List<Campaign> list(@AuthenticationPrincipal AccountPrincipal user) {
        return store.list(user.id());
    }

    @GetMapping("/{id}")
    ResponseEntity<Campaign> get(@AuthenticationPrincipal AccountPrincipal user, @PathVariable long id) {
        var campaign = store.find(user.id(), id)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
        return ResponseEntity.ok().eTag(editionTag(campaign)).body(campaign);
    }

    @GetMapping("/page")
    CampaignPage page(@AuthenticationPrincipal AccountPrincipal user,
                      @RequestParam(required = false) Long before, @RequestParam(defaultValue = "50") int limit) {
        if (limit < 1 || limit > 100 || (before != null && before < 1)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
        var rows = store.pageRows(user.id(), before, limit + 1);
        if (rows.size() <= limit) return new CampaignPage(rows, null);
        return new CampaignPage(rows.subList(0, limit), rows.get(limit - 1).id());
    }

    record CampaignPage(List<Campaign> items, Long nextBefore) {}

    @GetMapping("/audit")
    List<CampaignAudit.Event> audit(@AuthenticationPrincipal AccountPrincipal user, @RequestParam long campaign,
                                    @RequestParam(defaultValue = "50") int limit) {
        if (campaign < 1 || limit < 1 || limit > 100) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        return audit.latest(user.id(), campaign, limit);
    }

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    @Transactional
    Campaign create(@AuthenticationPrincipal AccountPrincipal user, @Valid @RequestBody Campaign.Input input,
                    @RequestHeader(name = "Idempotency-Key", required = false) String key,
                    @RequestHeader HttpHeaders headers) {
        validateDates(input);
        String registrationKey = registrationKey(key);
        String fingerprint = registrationKey == null ? null : registrationFingerprint(input);
        long owner = user.id();
        // Serialize by owner before looking up the key and saving a new campaign.
        boolean enabled = reminders.lockPreference(owner);
        if (registrationKey != null) {
            var existing = store.findRegistration(owner, registrationKey);
            if (existing.isPresent()) {
                var registration = existing.get();
                if (!fingerprint.equals(registration.fingerprint())) {
                    throw new ResponseStatusException(HttpStatus.CONFLICT);
                }
                return registration.campaign();
            }
        }
        Campaign saved = store.insert(owner, input, registrationKey, fingerprint);
        reminders.onSave(user.getUsername(), saved, enabled);
        audit.append(owner, saved.id(), CampaignAudit.Action.CREATED, null, saved.status());
        if (registrationKey != null) draftMetrics.recordOnCommit(headers.get("X-SnapFlow-Draft-Review"));
        return saved;
    }

    private String registrationKey(String value) {
        if (value == null) return null;
        try {
            String canonical = UUID.fromString(value).toString();
            if (canonical.equalsIgnoreCase(value)) return canonical;
        } catch (IllegalArgumentException ignored) {
            // Return the same status for all invalid key formats.
        }
        throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
    }

    private String registrationFingerprint(Campaign.Input input) {
        // Status and ISO dates cannot contain a newline. The free-text name comes last.
        String content = String.join("\n", input.status().name(), Objects.toString(input.visitDate(), ""),
                Objects.toString(input.reviewDueDate(), ""), Objects.toString(input.reapplyDate(), ""), input.name().strip());
        return Campaign.fingerprint(content);
    }

    @PutMapping("/{id}")
    @Transactional
    Campaign update(@AuthenticationPrincipal AccountPrincipal user, @PathVariable long id,
                    @Valid @RequestBody Campaign.Input input, @RequestHeader HttpHeaders headers) {
        validateDates(input);
        long owner = user.id();
        boolean enabled = reminders.lockPreference(owner);
        var previous = store.find(owner, id).orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
        List<String> expectedTags;
        try {
            expectedTags = headers.getIfMatch();
        } catch (IllegalArgumentException invalidTag) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
        if ((headers.containsKey(HttpHeaders.IF_MATCH) && !expectedTags.contains("*")
                && !expectedTags.contains(editionTag(previous))
                && !expectedTags.contains("\"" + previous.version() + "\""))
                || !store.update(owner, id, previous.version(), input)) {
            throw new ResponseStatusException(HttpStatus.PRECONDITION_FAILED);
        }
        Campaign saved = input.toCampaign(id, previous.version() + 1);
        reminders.onSave(user.getUsername(), saved, enabled);
        if (previous.status() != saved.status()) {
            audit.append(owner, id, CampaignAudit.Action.STATUS_CHANGED, previous.status(), saved.status());
        }
        return saved;
    }

    private String editionTag(Campaign campaign) {
        return "\"" + campaign.editTag() + "\"";
    }

    @DeleteMapping("/{id}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    @Transactional
    void delete(@AuthenticationPrincipal AccountPrincipal user, @PathVariable long id) {
        long owner = user.id();
        reminders.lockPreference(owner);
        var previous = store.status(owner, id).orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
        if (!store.delete(owner, id)) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        }
        audit.append(owner, id, CampaignAudit.Action.DELETED, previous, null);
    }

    @GetMapping("/email-reminders")
    @Transactional
    ReminderPreference reminderPreference(@AuthenticationPrincipal AccountPrincipal user) {
        return new ReminderPreference(reminders.lockPreference(user.id()));
    }

    @PutMapping("/email-reminders")
    @Transactional
    ReminderPreference updateReminderPreference(@AuthenticationPrincipal AccountPrincipal user, @Valid @RequestBody ReminderPreference preference) {
        long owner = user.id();
        boolean previous = reminders.lockPreference(owner);
        if (previous != preference.enabled()) {
            reminders.setPreference(owner, preference.enabled());
            if (preference.enabled()) {
                for (Campaign campaign : store.list(owner)) {
                    reminders.onSave(user.getUsername(), campaign, true);
                }
            }
        }
        return preference;
    }

    @GetMapping("/schedule")
    List<ScheduleEntry> schedule(@AuthenticationPrincipal AccountPrincipal user, @RequestParam String month) {
        YearMonth selected = parseMonth(month);
        List<ScheduleEntry> entries = new ArrayList<>();
        for (Campaign campaign : store.inMonth(user.id(), selected)) {
            addEntry(entries, selected, campaign, EventType.VISIT, campaign.visitDate());
            addEntry(entries, selected, campaign, EventType.REVIEW, campaign.reviewDueDate());
            addEntry(entries, selected, campaign, EventType.REAPPLY, campaign.reapplyDate());
        }
        entries.sort(Comparator.comparing(ScheduleEntry::date)
                .thenComparingLong(ScheduleEntry::campaignId)
                .thenComparing(ScheduleEntry::type));
        return entries;
    }

    @GetMapping("/statistics")
    CampaignStore.Statistics statistics(@AuthenticationPrincipal AccountPrincipal user, @RequestParam String month) {
        YearMonth selected = parseMonth(month);
        // Keep concurrent aggregations from queuing on the connection pool shared with other routes.
        if (!statisticsSlots.tryAcquire()) {
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE);
        }
        try {
            return store.statistics(user.id(), selected);
        } finally {
            statisticsSlots.release();
        }
    }

    private YearMonth parseMonth(String value) {
        try {
            YearMonth month = YearMonth.parse(value);
            validateDate(month.atDay(1));
            return month;
        } catch (DateTimeParseException exception) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
    }

    private void validateDates(Campaign.Input input) {
        validateDate(input.visitDate());
        validateDate(input.reviewDueDate());
        validateDate(input.reapplyDate());
    }

    private void validateDate(LocalDate date) {
        if (date != null && (date.getYear() < 1000 || date.getYear() > 9999)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
    }

    private void addEntry(List<ScheduleEntry> entries, YearMonth month, Campaign campaign, EventType type, LocalDate date) {
        if (date != null && YearMonth.from(date).equals(month)) {
            entries.add(new ScheduleEntry(campaign.id(), campaign.name(), campaign.status(), type, date));
        }
    }

    enum EventType {
        VISIT, REVIEW, REAPPLY
    }

    record ScheduleEntry(long campaignId, String campaignName, Campaign.Status status, EventType type, LocalDate date) {}

    record ReminderPreference(@NotNull Boolean enabled) {}
}
