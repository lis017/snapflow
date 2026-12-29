import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import javax.xml.XMLConstants;
import javax.xml.parsers.DocumentBuilderFactory;
import org.w3c.dom.Element;

class CoreTestEvidence {
    private record Requirement(String feature, String suite, List<String> methods) {
        Requirement(String feature, String suite, String... methods) {
            this(feature, "com.aiworkscheduler." + suite, List.of(methods));
        }
    }

    private static final List<Requirement> REQUIRED = List.of(
        new Requirement("registration", "SchedulerApplicationTests",
            "savesDatesAndStatusAndIsolatesEachUsersCampaigns",
            "staleCampaignEditCannotReplaceAnEarlierSave",
            "registrationRetryKeepsOneCampaignAndReminderPerOwner",
            "auditWriteFailureRollsBackTheCampaignChange"),
        new Requirement("account", "SchedulerApplicationTests",
            "sessionAndCsrfAreRequiredAndLogoutRevokesAccess",
            "passwordChangeAndDeletionRevokeOtherSessionsAndDeleteReminderRows"),
        new Requirement("community", "community.CommunityRequestsTests",
            "persistsServerAssignedProvenanceWithoutExposingAccounts"),
        new Requirement("account", "account.KakaoPilotLoginTests",
            "nicknameOrEmailNeverCreatesOrMatchesAnAccountAndEachConnectionNeedsTheRightState",
            "oneTimeConnectionKeepsTheSameScheduleAndRememberedDeviceCanBeRevoked"),
        new Requirement("account", "account.PilotAccountTests",
            "privateOnboardingTransfersTheSameAccountAndOnlyOptedInDevicesSurviveBrowserRestart"),
        new Requirement("extraction", "extraction.ExtractionContractTests",
            "textMatchesRequestAndDraftContract",
            "screenshotIsEncodedAndRelativeDateStaysBlankWithoutReference",
            "refusalLeavesUserAbleToEnterDetailsManually",
            "quotaPreventsExtraProviderRequestsAtTheHttpBoundary"),
        new Requirement("visit-acceptance", "reminder.MvpVisitAcceptanceTests",
            "confirmedVisitSendsOneReminder",
            "completedVisitCancelsReminderBeforeDelivery"),
        new Requirement("reminders", "reminder.ReminderLifecycleTests",
            "oneDayBeforeThroughCampaignApi",
            "providerRateLimitRespectsRetryAfterAndKeepsDeliveryKey",
            "expiredClaimReusesTheProviderKeyAndIgnoresLateCompletion",
            "optingOutDuringAnAcceptedSendDoesNotRepeatItAfterOptingIn"),
        new Requirement("statistics", "SchedulerApplicationTests",
            "statisticsUsesSeoulMonthAndKeepsUnknownDatesOutOfMonthlyCount"),
        new Requirement("statistics-admission", "campaign.CampaignStatisticsAdmissionTests",
            "excessStatisticsFailFastAndTheNextRequestCanRead",
            "databaseFailureReleasesTheSlot"),
        new Requirement("search-and-schedule", "SchedulerApplicationTests",
            "campaignPagesStayInAccountAndSkipNewRowsAfterTheCursor"),
        new Requirement("search-and-schedule", "campaign.CampaignSearchTests",
            "providerPlanAndFailureUseTheSameScenarioAsTheBrowserReplay",
            "plannedLookupAppliesOwnerStatusDateRoleAndBothRangeBoundaries"),
        new Requirement("search-and-schedule", "campaign.CampaignRecommendationsTests",
            "selectsOwnedActionableDatesAcrossYearBoundaryAndSurvivesThemeChange")
    );

    private static final Set<String> SYNTHETIC_FEATURES = Set.of(
            "extraction", "visit-acceptance", "statistics-admission");

    private static List<Requirement> syntheticRequirements() {
        var selected = REQUIRED.stream().filter(item -> SYNTHETIC_FEATURES.contains(item.feature())).toList();
        var selectedFeatures = selected.stream().map(Requirement::feature).toList();
        if (!selectedFeatures.containsAll(SYNTHETIC_FEATURES)) {
            throw new IllegalStateException("Synthetic rehearsal has an unregistered feature");
        }
        return selected;
    }

    public static void main(String[] args) throws Exception {
        boolean synthetic = args.length == 2 && "--synthetic-rehearsal".equals(args[1]);
        if (args.length != 1 && !synthetic) {
            throw new IllegalArgumentException("Expected the current Surefire report directory [--synthetic-rehearsal]");
        }
        var reports = Path.of(args[0]);
        var factory = DocumentBuilderFactory.newInstance();
        factory.setFeature(XMLConstants.FEATURE_SECURE_PROCESSING, true);
        factory.setAttribute(XMLConstants.ACCESS_EXTERNAL_DTD, "");
        factory.setAttribute(XMLConstants.ACCESS_EXTERNAL_SCHEMA, "");
        var parser = factory.newDocumentBuilder();
        var problems = new ArrayList<String>();
        int passed = 0;

        var requirements = synthetic ? syntheticRequirements() : REQUIRED;
        for (var requirement : requirements) {
            var report = reports.resolve("TEST-" + requirement.suite() + ".xml");
            if (!Files.isRegularFile(report)) {
                problems.add(requirement.feature() + ": missing report " + report.getFileName());
                continue;
            }
            var suite = parser.parse(report.toFile()).getDocumentElement();
            if (!"testsuite".equals(suite.getTagName()) || !requirement.suite().equals(suite.getAttribute("name"))) {
                problems.add(requirement.feature() + ": unexpected suite in " + report.getFileName());
                continue;
            }
            var cases = suite.getElementsByTagName("testcase");
            for (String method : requirement.methods()) {
                int matches = 0;
                boolean failed = false;
                for (int index = 0; index < cases.getLength(); index++) {
                    var test = (Element) cases.item(index);
                    var name = test.getAttribute("name");
                    if (!requirement.suite().equals(test.getAttribute("classname"))
                        || !(name.equals(method) || name.startsWith(method + "(") || name.startsWith(method + "["))) {
                        continue;
                    }
                    matches++;
                    failed |= test.getElementsByTagName("skipped").getLength() > 0
                        || test.getElementsByTagName("failure").getLength() > 0
                        || test.getElementsByTagName("error").getLength() > 0
                        || test.getElementsByTagName("flakyFailure").getLength() > 0
                        || test.getElementsByTagName("flakyError").getLength() > 0;
                }
                var label = requirement.feature() + ": " + requirement.suite() + "#" + method;
                if (matches == 0) problems.add(label + " did not run");
                else if (failed) problems.add(label + " was skipped, failed or passed only after a retry");
                else passed++;
            }
        }

        if (!problems.isEmpty()) {
            problems.forEach(System.err::println);
            System.exit(1);
        }
        System.out.println("Core test evidence: " + passed + " required methods passed");
    }
}
