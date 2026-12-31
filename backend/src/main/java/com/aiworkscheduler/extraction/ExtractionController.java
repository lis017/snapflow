package com.aiworkscheduler.extraction;

import com.aiworkscheduler.account.AccountPrincipal;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.format.annotation.DateTimeFormat;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.multipart.MultipartFile;
import org.springframework.web.server.ResponseStatusException;

import java.time.LocalDate;

@RestController
class ExtractionController {

    private final OpenAiExtraction extraction;
    private final ExtractionCallQuota quota;
    private final BlogOpenRouterSession openRouter;
    private final boolean openRouterPhotoEnabled;

    ExtractionController(OpenAiExtraction extraction, ExtractionCallQuota quota, BlogOpenRouterSession openRouter,
                         @Value("${app.extraction.openrouter-photo.enabled:false}") boolean openRouterPhotoEnabled) {
        this.extraction = extraction;
        this.quota = quota;
        this.openRouter = openRouter;
        this.openRouterPhotoEnabled = openRouterPhotoEnabled;
    }

    @GetMapping("/api/campaigns/extract/availability")
    ResponseEntity<Availability> availability(@AuthenticationPrincipal AccountPrincipal account, HttpServletRequest request) {
        String state = "disabled";
        if (extraction.isConfigured()) {
            state = quota.hasCapacity(account.id()) ? "ready" : "quota_exhausted";
        }
        boolean photoAccount = openRouterPhotoEnabled && openRouter.enabled();
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(new Availability(state, photoAccount,
                photoAccount && openRouter.connected(account.id(), request.getSession(false))));
    }

    @PostMapping(path = "/api/campaigns/extract", consumes = MediaType.MULTIPART_FORM_DATA_VALUE)
    Draft extract(@AuthenticationPrincipal AccountPrincipal account,
                  HttpServletRequest request,
                  @RequestParam(required = false) String provider,
                  @RequestParam(defaultValue = "false") boolean openRouterPhotoConsent,
                  @RequestParam(required = false) String text,
                  @RequestParam(required = false) MultipartFile image,
                  @RequestParam(defaultValue = "false") boolean reanalyze,
                  @RequestParam(required = false) @DateTimeFormat(iso = DateTimeFormat.ISO.DATE) LocalDate referenceDate) {
        boolean hasText = text != null && !text.isBlank();
        boolean hasImage = image != null && !image.isEmpty();
        if (hasText == hasImage || (reanalyze && !hasImage) || (hasText && text.length() > 6000)
                || (referenceDate != null && (referenceDate.getYear() < 1000 || referenceDate.getYear() > 9999))) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
        if (provider != null) {
            if (!"openrouter".equals(provider) || !hasImage) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
            if (!openRouterPhotoEnabled) throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE);
            if (!openRouterPhotoConsent || reanalyze) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
            return extraction.extractPhotoWithAccount(openRouter, account.id(), request.getSession(false), image, referenceDate);
        }
        return extraction.extract(hasText ? text : null, image, referenceDate, reanalyze, () -> quota.reserve(account.id()));
    }

    record Availability(String state, boolean openRouter, boolean openRouterConnected) {}
}
