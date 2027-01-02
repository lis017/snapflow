package com.aiworkscheduler.extraction;

import com.aiworkscheduler.account.AccountPrincipal;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.format.annotation.DateTimeFormat;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.multipart.MultipartFile;
import org.springframework.web.server.ResponseStatusException;

import java.time.LocalDate;

@RestController
class ExtractionController {

    private final OpenAiExtraction extraction;
    private final SharedExtractionAccess sharedAccess;

    private final BlogOpenRouterSession openRouter;
    private final boolean photoEnabled;
    private final PhotoRouting photoRouting;

    ExtractionController(OpenAiExtraction extraction, BlogOpenRouterSession openRouter,
                         SharedExtractionAccess sharedAccess,
                         @Value("${app.extraction.openrouter-photo.enabled:false}") boolean photoEnabled, PhotoRouting photoRouting) {
        this.extraction = extraction;
        this.sharedAccess = sharedAccess;
        this.openRouter = openRouter;
        this.photoEnabled = photoEnabled;
        this.photoRouting = photoRouting;
    }

    @GetMapping("/api/campaigns/extract/openrouter")
    ResponseEntity<PhotoAccount> photoAccount(@AuthenticationPrincipal AccountPrincipal account,
                                              HttpServletRequest request) {
        boolean enabled = photoEnabled && openRouter.enabled();
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(new PhotoAccount(
                enabled, enabled && openRouter.connected(account.id(), request.getSession(false))));
    }

    record PhotoAccount(boolean enabled, boolean connected) {}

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
            if (!"openrouter".equals(provider) || !hasImage || reanalyze) {
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
            }
            if (!photoEnabled) throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE);
            if (!openRouterPhotoConsent) throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
            return extraction.extractPhotoWithAccount(openRouter, account.id(), request.getSession(false), image, referenceDate);
        }
        if (hasImage && photoRouting.enabled()) {
            return photoRouting.extract(account, image, referenceDate, reanalyze);
        }
        if (!sharedAccess.allows(account)) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        return extraction.extract(hasText ? text : null, image, referenceDate, reanalyze);
    }
}
