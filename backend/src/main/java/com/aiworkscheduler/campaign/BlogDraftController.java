package com.aiworkscheduler.campaign;

import com.aiworkscheduler.account.AccountPrincipal;
import com.aiworkscheduler.extraction.BlogDrafts;
import com.aiworkscheduler.extraction.BlogOpenRouterSession;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.util.MultiValueMap;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

import java.net.URI;

@RestController
@RequestMapping("/api/campaigns")
class BlogDraftController {
    private final CampaignStore campaigns;
    private final BlogDrafts drafts;
    private final BlogOpenRouterSession openRouter;

    BlogDraftController(CampaignStore campaigns, BlogDrafts drafts, BlogOpenRouterSession openRouter) {
        this.campaigns = campaigns;
        this.drafts = drafts;
        this.openRouter = openRouter;
    }

    @GetMapping("/blog-draft/availability")
    ResponseEntity<Availability> availability(@AuthenticationPrincipal AccountPrincipal account,
                                               HttpServletRequest request) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(new Availability(
                drafts.enabled(), openRouter.enabled(), openRouter.connected(account.id(), request.getSession(false))));
    }

    @PostMapping("/blog-draft/openrouter")
    ResponseEntity<Authorization> connect(@AuthenticationPrincipal AccountPrincipal account,
                                          HttpServletRequest request,
                                          @RequestParam(defaultValue = "false") boolean photo) {
        var url = openRouter.start(account.id(), request.getSession(), photo);
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(new Authorization(url.toASCIIString()));
    }

    @GetMapping("/blog-draft/openrouter/callback")
    ResponseEntity<Void> callback(@AuthenticationPrincipal AccountPrincipal account, HttpServletRequest request,
                                  @RequestParam MultiValueMap<String, String> parameters) {
        var session = request.getSession(false);
        var state = single(parameters, "state");
        boolean photo = openRouter.photoReturn(account.id(), session, state);
        boolean connected = openRouter.complete(account.id(), session, state, single(parameters, "code"));
        String fragment = photo ? "photo-openrouter-" : "blog-openrouter-";
        return ResponseEntity.status(HttpStatus.SEE_OTHER)
                .location(URI.create("/#" + fragment + (connected ? "connected" : "error")))
                .header("Referrer-Policy", "no-referrer").cacheControl(CacheControl.noStore()).build();
    }

    @DeleteMapping("/blog-draft/openrouter")
    ResponseEntity<Void> disconnect(HttpServletRequest request) {
        openRouter.disconnect(request.getSession(false));
        return ResponseEntity.noContent().cacheControl(CacheControl.noStore()).build();
    }

    private static String single(MultiValueMap<String, String> parameters, String name) {
        var values = parameters.get(name);
        return values != null && values.size() == 1 ? values.getFirst() : null;
    }

    @PostMapping(path = "/{id}/blog-draft", consumes = MediaType.APPLICATION_JSON_VALUE)
    ResponseEntity<BlogDrafts.Draft> generate(@AuthenticationPrincipal AccountPrincipal account,
                                              @PathVariable long id, @RequestBody Input input,
                                              HttpServletRequest request) {
        // Validate without handing raw examples or notes to the binding-error logger.
        if (invalid(input.styleExample(), 3000) || invalid(input.visitNotes(), 1500)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
        var campaign = campaigns.find(account.id(), id)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
        var draft = drafts.generate(account.id(), request.getSession(false), campaign,
                input.styleExample().strip(), input.visitNotes().strip());
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(draft);
    }

    @ExceptionHandler(HttpMessageNotReadableException.class)
    ResponseEntity<Void> invalidJson() {
        return ResponseEntity.badRequest().cacheControl(CacheControl.noStore()).build();
    }

    private static boolean invalid(String input, int maxLength) {
        return input == null || input.length() > maxLength || input.isBlank();
    }

    record Availability(boolean enabled, boolean openRouter, boolean connected) {}
    record Authorization(String url) {}
    record Input(String styleExample, String visitNotes) {}
}
