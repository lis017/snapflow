package com.aiworkscheduler;

import com.aiworkscheduler.migration.GuardedIndexes;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class SchedulerApplication {

    public static void main(String[] args) throws Exception {
        if (args.length > 0 && "--guarded-indexes".equals(args[0])) {
            if (args.length != 2) throw new IllegalArgumentException("Pass one JSON index plan");
            GuardedIndexes.run(args[1]);
            return;
        }
        SpringApplication.run(SchedulerApplication.class, args);
    }
}
