package com.aiworkscheduler.campaign;

import com.aiworkscheduler.account.AccountPrincipal;
import com.aiworkscheduler.extraction.BlogDrafts;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
@RequestMapping("/api/campaigns")
class BlogDraftController {
    private final CampaignStore campaigns;
    private final BlogDrafts drafts;

    BlogDraftController(CampaignStore campaigns, BlogDrafts drafts) {
        this.campaigns = campaigns;
        this.drafts = drafts;
    }

    @GetMapping("/blog-draft/availability")
    ResponseEntity<Availability> availability() {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(new Availability(drafts.enabled()));
    }

    @PostMapping(path = "/{id}/blog-draft", consumes = MediaType.APPLICATION_JSON_VALUE)
    ResponseEntity<BlogDrafts.Draft> generate(@AuthenticationPrincipal AccountPrincipal account,
                                              @PathVariable long id, @RequestBody Input input) {
        // Validate without handing raw examples or notes to the binding-error logger.
        if (invalid(input.styleExample(), 3000) || invalid(input.visitNotes(), 1500)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
        var campaign = campaigns.find(account.id(), id)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
        var draft = drafts.generate(account.id(), campaign, input.styleExample().strip(), input.visitNotes().strip());
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(draft);
    }

    @ExceptionHandler(HttpMessageNotReadableException.class)
    ResponseEntity<Void> invalidJson() {
        return ResponseEntity.badRequest().cacheControl(CacheControl.noStore()).build();
    }

    private static boolean invalid(String input, int maxLength) {
        return input == null || input.length() > maxLength || input.isBlank();
    }

    record Availability(boolean enabled) {}
    record Input(String styleExample, String visitNotes) {}
}
