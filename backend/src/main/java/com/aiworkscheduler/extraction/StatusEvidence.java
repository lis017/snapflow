package com.aiworkscheduler.extraction;

import java.util.regex.Pattern;

/** Conservative evidence for the four supported Korean campaign states. */
enum StatusEvidence {
    APPLIED("신청", "신청(?:이)?\\s*(?:완료(?:되었습니다)?|접수(?:되었습니다)?|되었습니다)"),
    SELECTED("선정", "선정(?:\\s*안내|되었습니다|되셨습니다|되었어요)?"),
    VISITED("방문 완료", "방문\\s*(?:완료(?:되었습니다|했습니다)?|을 완료했습니다)"),
    REVIEW_COMPLETED("리뷰 완료", "리뷰\\s*(?:완료(?:되었습니다|했습니다)?|를 완료했습니다|작성 완료(?:되었습니다)?)");

    private static final Pattern TITLE = Pattern.compile("^\\[[^\\[\\]]+]\\s*");
    private static final Pattern SENTENCE = Pattern.compile("(?<=[.!])\\s+");
    private static final Pattern LABEL = Pattern.compile("^상태\\s*:\\s*");
    private static final Pattern REVERSAL = Pattern.compile(
            "미선정|미신청|(?:신청|선정|방문 완료|리뷰 완료)(?:이|가|은|는|을|를)?\\s*(?:취소|철회|되지\\s*않)");

    private final String label;
    private final Pattern affirmative;

    StatusEvidence(String label, String affirmative) {
        this.label = label;
        this.affirmative = Pattern.compile(affirmative);
    }

    static StatusEvidence statusIn(String clause) {
        String text = normalize(clause).replaceFirst("[.!]$", "").stripTrailing();
        var labelPrefix = LABEL.matcher(text);
        boolean labeled = labelPrefix.find();
        if (labeled) text = text.substring(labelPrefix.end());
        for (StatusEvidence status : values()) {
            if ((labeled && text.equals(status.label)) || status.affirmative.matcher(text).matches()) {
                return status;
            }
        }
        return null;
    }

    static boolean supports(String value, String quote, String source) {
        String quoted = normalize(quote);
        boolean supportingQuote = false;
        for (String line : source.lines().toList()) {
            String withoutTitle = TITLE.matcher(line.strip()).replaceFirst("");
            for (String clause : SENTENCE.split(withoutTitle)) {
                if (REVERSAL.matcher(clause).find()) return false;
                StatusEvidence status = statusIn(clause);
                if (status == null) continue;
                if (!status.name().equals(value)) return false;
                if (clause.contains(quote) && coversLabel(status, quoted)) supportingQuote = true;
            }
        }
        return supportingQuote;
    }

    private static boolean coversLabel(StatusEvidence status, String quote) {
        return switch (status) {
            case APPLIED, SELECTED -> quote.contains(status.label);
            case VISITED -> quote.startsWith("방문") && quote.contains("완료");
            case REVIEW_COMPLETED -> quote.startsWith("리뷰") && quote.contains("완료");
        };
    }

    private static String normalize(String text) {
        return text.strip().replaceAll("\\s+", " ");
    }
}
