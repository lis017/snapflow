package com.aiworkscheduler.extraction;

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

    ExtractionController(OpenAiExtraction extraction) {
        this.extraction = extraction;
    }

    @PostMapping(path = "/api/campaigns/extract", consumes = MediaType.MULTIPART_FORM_DATA_VALUE)
    Draft extract(@RequestParam(required = false) String text,
                  @RequestParam(required = false) MultipartFile image,
                  @RequestParam(defaultValue = "false") boolean reanalyze,
                  @RequestParam(required = false) @DateTimeFormat(iso = DateTimeFormat.ISO.DATE) LocalDate referenceDate) {
        boolean hasText = text != null && !text.isBlank();
        boolean hasImage = image != null && !image.isEmpty();
        if (hasText == hasImage || (reanalyze && !hasImage) || (hasText && text.length() > 6000)
                || (referenceDate != null && (referenceDate.getYear() < 1000 || referenceDate.getYear() > 9999))) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
        return extraction.extract(hasText ? text : null, image, referenceDate, reanalyze);
    }
}
