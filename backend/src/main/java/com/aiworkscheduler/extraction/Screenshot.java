package com.aiworkscheduler.extraction;

import org.springframework.http.HttpStatus;
import org.springframework.web.multipart.MultipartFile;
import org.springframework.web.server.ResponseStatusException;

import javax.imageio.ImageIO;
import javax.imageio.stream.MemoryCacheImageInputStream;
import javax.imageio.stream.MemoryCacheImageOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.util.Base64;
import java.util.Locale;

final class Screenshot {

    private Screenshot() {}

    static String dataUrl(MultipartFile file) {
        try (var input = new MemoryCacheImageInputStream(file.getInputStream())) {
            var readers = ImageIO.getImageReaders(input);
            if (!readers.hasNext()) throw new ResponseStatusException(HttpStatus.UNSUPPORTED_MEDIA_TYPE);
            var reader = readers.next();
            try {
                reader.setInput(input, true, true);
                String format = reader.getFormatName().toLowerCase(Locale.ROOT);
                if (!format.equals("png") && !format.equals("jpeg")) {
                    throw new ResponseStatusException(HttpStatus.UNSUPPORTED_MEDIA_TYPE);
                }
                long pixels = (long) reader.getWidth(0) * reader.getHeight(0);
                if (pixels > 12_000_000) throw new ResponseStatusException(HttpStatus.PAYLOAD_TOO_LARGE);

                var buffer = new ByteArrayOutputStream();
                try (var output = new MemoryCacheImageOutputStream(buffer)) {
                    // Re-encode only the pixels, without original metadata.
                    if (!ImageIO.write(reader.read(0), format, output)) {
                        throw new ResponseStatusException(HttpStatus.UNSUPPORTED_MEDIA_TYPE);
                    }
                }
                if (buffer.size() > 8 * 1024 * 1024) {
                    throw new ResponseStatusException(HttpStatus.PAYLOAD_TOO_LARGE);
                }
                return "data:image/" + format + ";base64," + Base64.getEncoder().encodeToString(buffer.toByteArray());
            } finally {
                reader.dispose();
            }
        } catch (IOException exception) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
    }
}
