package com.aiworkscheduler.community;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.mock.web.MockHttpSession;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;

import static org.springframework.http.MediaType.APPLICATION_JSON;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:community_requests;MODE=MySQL;DB_CLOSE_DELAY=-1",
        "SNAPFLOW_COMMUNITY_OPERATOR_IDS=901",
        "SNAPFLOW_COMMUNITY_PILOT_IDS=901,902"
})
@AutoConfigureMockMvc
class CommunityRequestsTests {
    private static final String BOARD = "/api/community/requests";
    private static final String PASSWORD = "fixture-password-123";

    @Autowired MockMvc mvc;
    @Autowired JdbcClient database;
    @Autowired PasswordEncoder passwords;
    @Autowired ObjectMapper json;

    @Test
    void persistsServerAssignedProvenanceWithoutExposingAccounts() throws Exception {
        var operator = login(901, "operator@example.test");
        var pilot = login(902, "pilot@example.test");
        var general = login(903, "general@example.test");

        mvc.perform(get(BOARD)).andExpect(status().isUnauthorized());
        mvc.perform(post(BOARD).session(pilot).contentType(APPLICATION_JSON).content("{}"))
                .andExpect(status().isForbidden());
        submit(pilot, "{\"title\":\"   \",\"body\":\"필요한 변경\"}", 400);
        submit(pilot, "{\"title\":\"\\u00A0\",\"body\":\"필요한 변경\"}", 400);
        submit(pilot, "{\"title\":\"\\uFEFF\",\"body\":\"필요한 변경\"}", 400);
        submit(pilot, "{\"title\":\"\\u001C\\u200B\\u001C\",\"body\":\"필요한 변경\"}", 400);
        submit(pilot, "{\"title\":\"사진 일정 개선\",\"body\":\"등록 단계 개선\"}", 201);
        submit(operator, "{\"title\":\"운영자 메모\",\"body\":\"추가 확인\",\"origin\":\"PILOT\",\"authorId\":902}", 201);
        submit(general, "{\"title\":\"다른 제안\",\"body\":\"목록 탐색\"}", 201);

        mvc.perform(get(BOARD).session(pilot))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.items[0].origin").value("ACCOUNT"))
                .andExpect(jsonPath("$.items[1].origin").value("OPERATOR"))
                .andExpect(jsonPath("$.items[2].origin").value("PILOT"))
                .andExpect(jsonPath("$.items[2].createdAt").isString())
                .andExpect(jsonPath("$.items[2].authorId").doesNotHaveJsonPath())
                .andExpect(jsonPath("$.items[2].email").doesNotHaveJsonPath());

        database.sql("DELETE FROM app_user WHERE id = 902").update();
        mvc.perform(get(BOARD).session(operator)).andExpect(jsonPath("$.items.length()").value(2));
    }

    private void submit(MockHttpSession session, String content, int expected) throws Exception {
        mvc.perform(write(post(BOARD), session).contentType(APPLICATION_JSON).content(content))
                .andExpect(status().is(expected));
    }

    private MockHttpSession login(long id, String email) throws Exception {
        database.sql("INSERT INTO app_user (id, email, password_hash) VALUES (:id, :email, :hash)")
                .param("id", id).param("email", email).param("hash", passwords.encode(PASSWORD)).update();
        var session = new MockHttpSession();
        var request = write(post("/api/auth/login"), session)
                .param("email", email).param("password", PASSWORD);
        return (MockHttpSession) mvc.perform(request).andExpect(status().isNoContent())
                .andReturn().getRequest().getSession(false);
    }

    private MockHttpServletRequestBuilder write(MockHttpServletRequestBuilder request, MockHttpSession session)
            throws Exception {
        var csrf = json.readTree(mvc.perform(get("/api/auth/csrf").session(session))
                .andExpect(status().isOk()).andReturn().getResponse().getContentAsString());
        return request.session(session).header(csrf.get("headerName").asText(), csrf.get("token").asText());
    }
}
