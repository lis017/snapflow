package com.aiworkscheduler.reminder;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.TestPropertySource;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;

import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@TestPropertySource(properties = "spring.datasource.url=jdbc:h2:mem:reminderInquiry;MODE=MySQL;DB_CLOSE_DELAY=-1")
class ReminderInquiryTests extends ReminderIntegrationSupport {
    @MockitoSpyBean JdbcClient jdbc;
    @Autowired ReminderInquiry inquiry;

    @Test
    void scopesDiagnosisToOwnerAndCurrentDate() throws Exception {
        var owner = account();
        var other = account();
        long id = create(owner, selected("2026-12-13"));
        expect(owner, id, "PREFERENCE_OFF");
        preference(owner, true);
        expect(owner, id, "SCHEDULED");

        at("2026-12-12T00:00:00Z");
        when(mail.send(any())).thenReturn(ResendMail.Result.REJECTED);
        scheduler.sendDue();
        expect(owner, id, "PROVIDER_REJECTED");

        change(owner, id, selected("2026-12-15"));
        expect(owner, id, "SCHEDULED");
        mvc.perform(get(path(id)).session(other.session())).andExpect(status().isNotFound());
        mvc.perform(get(path(id))).andExpect(status().isUnauthorized());
    }

    @Test
    void distinguishesRetryProviderAcceptanceAndUnconfirmedLegacyFailure() throws Exception {
        var owner = account();
        preference(owner, true);
        long id = create(owner, selected("2026-12-12"));
        at("2026-12-11T00:00:00Z");
        expect(owner, id, "DUE_UNKNOWN");
        verify(mail, never()).send(any());

        when(mail.send(any())).thenReturn(ResendMail.Result.RETRY, ResendMail.Result.ACCEPTED);
        scheduler.sendDue();
        expect(owner, id, "RETRY_DUE").andExpect(jsonPath("$.evidence.nextAttemptAt").value("2026-12-11T00:01:00Z"));
        // An older worker can record a real retry without clearing expired claim metadata.
        jdbc.sql("UPDATE email_reminder SET delivery_claim_until = next_attempt_at - 60 WHERE campaign_id = :id")
                .param("id", id).update();
        expect(owner, id, "RETRY_DUE").andExpect(jsonPath("$.evidence.nextAttemptAt").value("2026-12-11T00:01:00Z"));
        at("2026-12-11T00:01:00Z");
        scheduler.sendDue();
        expect(owner, id, "ACCEPTED").andExpect(jsonPath("$.message").value(
                "메일 공급자가 발송 요청을 수락했습니다. 받은편지함 도착 여부는 확인되지 않습니다."));

        jdbc.sql("UPDATE email_reminder SET state='FAILED', last_outcome=NULL WHERE campaign_id=:id").param("id", id).update();
        expect(owner, id, "FAILURE_UNKNOWN").andExpect(jsonPath("$.verdict").value("UNCONFIRMED"))
                .andExpect(jsonPath("$.nextChecks[0]").value("PROVIDER_LOG"));
    }

    @Test
    void matchesBaselineThreeFixturesWithOneEvidenceReadEach() throws Exception {
        var owner = account();
        preference(owner, true);
        var codes = List.of("PROVIDER_REJECTED", "RETRY_EXHAUSTED", "RECIPIENT_BLOCKED");
        var ids = new java.util.ArrayList<Long>();
        for (String cause : codes) {
            long id = create(owner, selected("2027-01-10"));
            jdbc.sql("UPDATE email_reminder SET state='FAILED',attempts=1,last_outcome=:cause WHERE campaign_id=:id")
                    .param("cause", cause).param("id", id).update();
            ids.add(id);
        }
        long ownerId = jdbc.sql("SELECT id FROM app_user WHERE email=:email")
                .param("email", owner.email()).query(Long.class).single();
        clearInvocations(jdbc);
        for (int i = 0; i < ids.size(); i++) {
            assertThat(inquiry.read(ownerId, ids.get(i), ReminderPolicy.Kind.VISIT).finding().name()).isEqualTo(codes.get(i));
        }
        verify(jdbc, times(3)).sql(anyString());
        System.out.println("INQUIRY_TOP_DOWN fixtures=3 reads=3 expected_findings=3");
    }

    private static Map<String, String> selected(String date) {
        return Map.of("name", "synthetic", "status", "SELECTED", "visitDate", date);
    }

    private static String path(long id) {
        return "/api/campaigns/" + id + "/reminder-diagnosis/VISIT";
    }

    private org.springframework.test.web.servlet.ResultActions expect(Account owner, long id, String finding) throws Exception {
        return mvc.perform(get(path(id)).session(owner.session())).andExpect(status().isOk())
                .andExpect(jsonPath("$.finding").value(finding))
                .andExpect(jsonPath("$.evidence.recipient").doesNotExist())
                .andExpect(jsonPath("$.evidence.deliveryKey").doesNotExist());
    }
}
