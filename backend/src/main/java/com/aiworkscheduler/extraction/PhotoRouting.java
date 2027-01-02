package com.aiworkscheduler.extraction;

import com.aiworkscheduler.account.AccountPrincipal;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;
import org.springframework.web.multipart.MultipartFile;
import org.springframework.web.server.ResponseStatusException;

import java.time.LocalDate;
import java.util.Arrays;
import java.util.Set;
import java.util.stream.Collectors;

@Component
class PhotoRouting {
    private final OpenAiExtraction extraction;
    private final SharedExtractionAccess sharedAccess;
    private final boolean enabled;
    private final String qualifiedModel;
    private final Set<Long> premiumAccounts;

    PhotoRouting(OpenAiExtraction extraction, SharedExtractionAccess sharedAccess,
                 @Value("${app.extraction.photo-routing.enabled:false}") boolean enabled,
                 @Value("${app.extraction.photo-routing.qualified-model:}") String qualifiedModel,
                 @Value("${app.extraction.photo-routing.correct-fields:0}") int correctFields,
                 @Value("${app.extraction.photo-routing.total-fields:0}") int totalFields,
                 @Value("${app.extraction.photo-routing.premium-account-ids:}") String premiumAccountIds) {
        this.extraction = extraction;
        this.sharedAccess = sharedAccess;
        this.enabled = enabled;
        this.qualifiedModel = meetsFreeQuality(correctFields, totalFields) ? qualifiedModel.strip() : "";
        this.premiumAccounts = Arrays.stream(premiumAccountIds.split(","))
                .map(String::strip).filter(id -> !id.isEmpty()).map(Long::valueOf)
                .collect(Collectors.toUnmodifiableSet());
    }

    static boolean meetsFreeQuality(int correctFields, int totalFields) {
        return totalFields >= 20 * Draft.FIELDS.size() && totalFields % Draft.FIELDS.size() == 0
                && correctFields <= totalFields && correctFields * 100L >= totalFields * 95L;
    }

    boolean enabled() {
        return enabled;
    }

    Draft extract(AccountPrincipal account, MultipartFile image, LocalDate reference, boolean retry) {
        if (account == null) throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
        boolean premium = premiumAccounts.contains(account.id());
        if (!premium && !sharedAccess.allows(account)) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        if (!premium && !extraction.economyQualified(qualifiedModel)) {
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE);
        }
        return extraction.extractAdaptivePhoto(image, reference, premium || retry, qualifiedModel);
    }
}
