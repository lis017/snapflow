import java.util.List;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import org.springframework.boot.WebApplicationType;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.context.ConfigurableApplicationContext;
import org.springframework.context.annotation.Configuration;

class BrokerLogbackProbe {
    private static final Object LIFECYCLE = new Object();
    private static final String UNDEFINED_FORMAT = "CONSOLE_LOG_STRUCTURED_FORMAT_IS_UNDEFINED";

    @Configuration(proxyBeanMethods = false)
    static class Fixture {}

    public static void main(String[] args) throws Exception {
        if (args.length != 2 || !List.of("baseline", "guarded").contains(args[0])) {
            throw new IllegalArgumentException("Usage: BrokerLogbackProbe.java baseline|guarded PAIRS");
        }
        boolean guarded = args[0].equals("guarded");
        int pairs = Integer.parseInt(args[1]);
        if (pairs < 1) throw new IllegalArgumentException("PAIRS must be positive");
        int startFailures = 0;
        int closeFailures = 0;
        int matchingStartupFailures = 0;
        try (var workers = Executors.newFixedThreadPool(2)) {
            for (int i = 0; i < pairs; i++) {
                var barrier = new CyclicBarrier(2);
                var a = workers.submit(() -> startAndClose(guarded, barrier));
                var b = workers.submit(() -> startAndClose(guarded, barrier));
                for (var future : List.of(a, b)) {
                    var outcome = future.get(30, TimeUnit.SECONDS);
                    if (outcome == Outcome.MATCHING_STARTUP_FAILURE) matchingStartupFailures++;
                    if (outcome == Outcome.MATCHING_STARTUP_FAILURE || outcome == Outcome.OTHER_STARTUP_FAILURE) startFailures++;
                    if (outcome == Outcome.CLOSE_FAILURE) closeFailures++;
                }
            }
        }
        System.out.printf("LOG_PROBE mode=%s starts=%d startupFailures=%d closeFailures=%d matchingStartupFailures=%d%n",
                args[0], pairs * 2, startFailures, closeFailures, matchingStartupFailures);
        if (guarded && (startFailures > 0 || closeFailures > 0)) System.exit(1);
    }

    private static Outcome startAndClose(boolean guarded, CyclicBarrier barrier) throws Exception {
        barrier.await(10, TimeUnit.SECONDS);
        ConfigurableApplicationContext context;
        try {
            if (guarded) {
                synchronized (LIFECYCLE) { context = start(); }
            } else {
                context = start();
            }
        } catch (RuntimeException error) {
            for (Throwable cause = error; cause != null; cause = cause.getCause()) {
                if (cause.getMessage() != null && cause.getMessage().contains(UNDEFINED_FORMAT)) {
                    return Outcome.MATCHING_STARTUP_FAILURE;
                }
            }
            return Outcome.OTHER_STARTUP_FAILURE;
        }
        try {
            if (guarded) {
                synchronized (LIFECYCLE) { context.close(); }
            } else {
                context.close();
            }
        } catch (RuntimeException error) {
            return Outcome.CLOSE_FAILURE;
        }
        return Outcome.PASSED;
    }

    private static ConfigurableApplicationContext start() {
        return new SpringApplicationBuilder(Fixture.class).web(WebApplicationType.NONE)
                .run("--spring.main.banner-mode=off", "--spring.main.log-startup-info=false");
    }

    private enum Outcome { PASSED, MATCHING_STARTUP_FAILURE, OTHER_STARTUP_FAILURE, CLOSE_FAILURE }
}
