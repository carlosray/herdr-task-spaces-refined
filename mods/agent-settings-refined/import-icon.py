"""Copy a local, self-contained image under a stable Herdr asset name."""
import hashlib
from pathlib import Path
import sys
import xml.etree.ElementTree as ET


def install(root, path):
    if not path.is_file() or path.stat().st_size > 1024 * 1024:
        raise ValueError('Choose a local image up to 1 MB.')
    data = path.read_bytes()
    if data.startswith(b'\x89PNG\r\n\x1a\n') and data[12:16] == b'IHDR' and b'IEND' in data[-16:]:
        if not all(0 < int.from_bytes(data[i:i+4], 'big') <= 2048 for i in [16,20]):
            raise ValueError('Choose a PNG up to 2048 × 2048.')
        extension = 'png'
    else:
        text = data.decode('utf-8-sig')
        if '<!' in text or 'url(' in text.lower():
            raise ValueError('Use a plain SVG without external resources.')
        svg = ET.fromstring(text)
        if svg.tag.split('}')[-1] != 'svg':
            raise ValueError('Choose a PNG or SVG.')
        for node in svg.iter():
            if node.tag.split('}')[-1] not in 'svg g path circle ellipse line rect polygon polyline title desc'.split() or any(
                k.split('}')[-1].lower().startswith(('on','href','style')) for k in node.attrib):
                raise ValueError('Choose a plain vector icon or PNG.')
        extension = 'svg'
    name = 'icons/custom-' + hashlib.sha256(data).hexdigest() + '.' + extension
    dest = root/name
    dest.parent.mkdir(exist_ok=True)
    if not dest.exists():
        with dest.open('xb') as file:
            file.write(data)
    elif dest.is_symlink() or dest.read_bytes() != data:
        raise ValueError('The destination already contains another icon.')
    return name


if __name__ == '__main__':
    try:
        print(install(Path(sys.argv[1]), Path(sys.argv[2])))
    except (OSError, ValueError, ET.ParseError):
        sys.exit('Choose a plain SVG or PNG up to 1 MB and 2048 × 2048.')
