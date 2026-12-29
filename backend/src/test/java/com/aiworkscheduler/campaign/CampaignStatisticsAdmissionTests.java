package com.aiworkscheduler.campaign;

import com.aiworkscheduler.account.AccountPrincipal;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

import java.time.YearMonth;
import java.util.ArrayList;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class CampaignStatisticsAdmissionTests {

    private static final YearMonth MONTH = YearMonth.of(2027, 1);
    private static final CampaignStore.Statistics TOTALS = new CampaignStore.Statistics(
            MONTH.toString(), 0, 0, Map.of());

    private final AccountPrincipal account = mock(AccountPrincipal.class);
    private final CampaignStore store = mock(CampaignStore.class);
    private final CampaignController controller = new CampaignController(store, null, null, null, 1);

    @Test
    void excessStatisticsFailFastAndTheNextRequestCanRead() throws Exception {
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        when(account.id()).thenReturn(1L);
        when(store.statistics(1L, MONTH)).thenAnswer(invocation -> {
            entered.countDown();
            assertTrue(release.await(5, TimeUnit.SECONDS));
            return TOTALS;
        });
        int concurrentAttempts = 8;
        try (var worker = Executors.newFixedThreadPool(concurrentAttempts + 1)) {
            var running = worker.submit(() -> controller.statistics(account, MONTH.toString()));
            try {
                assertTrue(entered.await(5, TimeUnit.SECONDS));
                var rejected = new ArrayList<Future<ResponseStatusException>>();
                for (int index = 0; index < concurrentAttempts; index++) {
                    rejected.add(worker.submit(() -> assertThrows(ResponseStatusException.class,
                            () -> controller.statistics(account, MONTH.toString()))));
                }
                for (var attempt : rejected) {
                    assertEquals(HttpStatus.SERVICE_UNAVAILABLE, attempt.get(5, TimeUnit.SECONDS).getStatusCode());
                }
                var invalid = assertThrows(ResponseStatusException.class,
                        () -> controller.statistics(account, "invalid"));
                assertEquals(HttpStatus.BAD_REQUEST, invalid.getStatusCode());
            } finally {
                release.countDown();
            }
            assertSame(TOTALS, running.get(5, TimeUnit.SECONDS));
        }
        assertSame(TOTALS, controller.statistics(account, MONTH.toString()));
    }

    @Test
    void databaseFailureReleasesTheSlot() {
        when(account.id()).thenReturn(1L);
        when(store.statistics(1L, MONTH)).thenThrow(new IllegalStateException()).thenReturn(TOTALS);
        assertThrows(IllegalStateException.class, () -> controller.statistics(account, MONTH.toString()));
        assertSame(TOTALS, controller.statistics(account, MONTH.toString()));
    }
}
