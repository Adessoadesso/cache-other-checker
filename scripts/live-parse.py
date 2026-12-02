"""Parse HTTP response bodies for the live checker using the standard library."""
import io
import json
import sys
import xml.etree.ElementTree as ET
from html.parser import HTMLParser


class Page(HTMLParser):
    def __init__(self):
        super().__init__()
        self.tags = []
        self.pending = False
        self.script = False
        self.messages = []
        self.message = None
        self.json_ld = None
        self.videos = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        self.tags.append((tag, attrs))
        if tag == "script" and (attrs.get("type") or "").lower() == "application/ld+json":
            self.json_ld = []
        self.script = self.script or tag in ("script", "style")
        classes = set((attrs.get("class") or "").split())
        form_classes = {
            "enquiry-form__confirmation", "enquiry-form__error",
            "blog-comment__confirmation", "blog-comment__error",
            "live-notify__confirmation", "live-notify__error",
            "author-page__confirmation", "author-page__error",
        }
        if (tag == "p" and "hidden" in attrs and classes & form_classes
                or attrs.get("id") in ("reserve-done-heading", "reserve-done-msg")):
            self.message = (attrs.get("id") or " ".join(sorted(classes)), tag, [])

    def handle_data(self, data):
        if self.json_ld is not None:
            self.json_ld.append(data)
        if not self.script:
            self.pending |= "photo pending" in " ".join(data.lower().split())
            if self.message:
                self.message[2].append(data)

    def handle_endtag(self, tag):
        if tag == "script" and self.json_ld is not None:
            self.videos.extend(video_objects(json.loads("".join(self.json_ld))))
            self.json_ld = None
        if tag in ("script", "style"):
            self.script = False
        if self.message and self.message[1] == tag:
            name, _, data = self.message
            if "".join(data).strip():
                self.messages.append(name)
            self.message = None


def video_objects(node):
    if isinstance(node, dict):
        types = node.get("@type")
        if types == "VideoObject" or isinstance(types, list) and "VideoObject" in types:
            yield node
        for child in node.values():
            yield from video_objects(child)
    elif isinstance(node, list):
        for child in node:
            yield from video_objects(child)


def xml_info(data):
    # Reject DTDs: the public feeds do not use them.
    if b"<!DOCTYPE" in data.upper():
        raise ValueError("unexpected XML DTD")
    root = ET.fromstring(data)
    sm = "{http://www.sitemaps.org/schemas/sitemap/0.9}"
    img = "{http://www.google.com/schemas/sitemap-image/1.1}"
    video = "{http://www.google.com/schemas/sitemap-video/1.1}"
    media = "{http://search.yahoo.com/mrss/}"
    entries = root.findall(sm + "url") + root.findall(sm + "sitemap")
    return {
        "root": root.tag,
        "locations": [e.findtext(sm + "loc") for e in entries],
        "images": [e.findtext(img + "loc") for e in root.iter(img + "image")],
        "videos": len(list(root.iter(video + "video"))),
        "videoEntries": [
            {"url": e.findtext(sm + "loc"), "name": item.findtext(video + "title"),
             "description": item.findtext(video + "description"),
             "thumbnailUrl": item.findtext(video + "thumbnail_loc"),
             "embedUrl": item.findtext(video + "player_loc"),
             "uploadDate": item.findtext(video + "publication_date"),
             "durationSeconds": item.findtext(video + "duration")}
            for e in entries for item in e.findall(video + "video")
        ],
        "items": [
            {"link": e.findtext("link"), "title": e.findtext("title"),
             "media": [m.attrib for m in e.findall(media + "content")]}
            for e in root.findall("channel/item")
        ],
    }


def image_info(data):
    from PIL import Image, UnidentifiedImageError
    Image.MAX_IMAGE_PIXELS = 24_000_000
    try:
        with Image.open(io.BytesIO(data)) as image:
            if image.width * image.height > Image.MAX_IMAGE_PIXELS:
                return {"mime": None, "imageError": "image exceeds 24 megapixels"}
            mime = Image.MIME.get(image.format)
            image.verify()
        with Image.open(io.BytesIO(data)) as image:
            image.load()
            return {"mime": mime, "width": image.width, "height": image.height}
    except (OSError, ValueError, SyntaxError, UnidentifiedImageError, Image.DecompressionBombError) as error:
        return {"mime": None, "imageError": str(error)}


if __name__ == "__main__":
    data = sys.stdin.buffer.read()
    if sys.argv[1] == "xml":
        result = xml_info(data)
    elif sys.argv[1] == "image":
        result = image_info(data)
    else:
        page = Page()
        page.feed(data.decode("utf-8"))
        result = {"tags": page.tags, "pending": page.pending, "messages": page.messages, "videos": page.videos}
    print(json.dumps(result))
