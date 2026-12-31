package com.aiworkscheduler.extraction;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class PhotoCandidateExperimentTests {
    @Test
    void aCheaperCandidateNeedsFullCoverageAndNoNewWrongEntries() {
        var baseline = new PhotoCandidateExperiment.Result(20, 84, 0, 0.06);
        assertTrue(PhotoCandidateExperiment.qualifies(new PhotoCandidateExperiment.Result(20, 95, 0, 0.03), baseline, 20));
        assertFalse(PhotoCandidateExperiment.qualifies(new PhotoCandidateExperiment.Result(20, 94, 0, 0.03), baseline, 20));
        assertFalse(PhotoCandidateExperiment.qualifies(new PhotoCandidateExperiment.Result(20, 96, 1, 0.03), baseline, 20));
        assertFalse(PhotoCandidateExperiment.qualifies(new PhotoCandidateExperiment.Result(20, 96, 0, 0.06), baseline, 20));
        assertFalse(PhotoCandidateExperiment.qualifies(new PhotoCandidateExperiment.Result(19, 95, 0, 0.03), baseline, 20));
    }
}
