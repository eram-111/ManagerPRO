"""Read and write our trusted, three-tab demo workbooks using the sample's styles.

Only supports the bundled layout with inline text, numbers and blank cells.
Dates are ISO text. External uploads need a full Excel reader and validation.
"""

from pathlib import Path
from string import ascii_uppercase
from xml.etree import ElementTree as ET
from xml.sax.saxutils import escape
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

SAMPLE = Path(__file__).with_name("sample.xlsx")
NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"


def rows(book, number):
    """Return each Excel row in column order, including blank cells."""
    with book.open(f"xl/worksheets/sheet{number}.xml") as source:
        for _, node in ET.iterparse(source):
            if node.tag != f"{{{NS}}}row":
                continue
            values = []
            for cell in node.findall("{*}c"):
                index = ascii_uppercase.index(cell.get("r")[0])
                values.extend([None] * (index - len(values)))
                value = "".join(cell.itertext())
                if value and cell.get("t") == "n":
                    value = int(value)
                values.append(value if value != "" else None)
            yield values
            node.clear()


def sheet_xml(table):
    width = len(table[0])
    area = f"A1:{ascii_uppercase[width - 1]}{len(table)}"
    xml = [f'<worksheet xmlns="{NS}"><dimension ref="{area}"/>',
           '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" '
           'activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>']
    for i, column in enumerate(zip(*table), 1):
        size = min(54, max(12, max(len(str(v)) for v in column) + 4))
        xml.append(f'<col min="{i}" max="{i}" width="{size}" customWidth="1"/>')
    xml.append('</cols><sheetData>')
    for number, row in enumerate(table, 1):
        if len(row) != width:
            raise ValueError("Unexpected column count")
        xml.append(f'<row r="{number}" ht="28" customHeight="1">')
        for letter, value in zip(ascii_uppercase, row):
            cell = f'<c r="{letter}{number}" s="{3 if number == 1 else 2}"'
            if value is None:
                xml.append(cell + '/>')
            elif isinstance(value, int):
                xml.append(cell + f' t="n"><v>{value}</v></c>')
            else:
                xml.append(cell + f' t="inlineStr"><is><t>{escape(value)}</t></is></c>')
        xml.append('</row>')
    xml.append(f'</sheetData><autoFilter ref="{area}"/></worksheet>')
    return ''.join(xml)


def write_workbook(path, sheets):
    """Keep workbook relationships and styles, replace the three sheets and metadata."""
    if len(sheets) != 3 or path.resolve() == SAMPLE.resolve():
        raise ValueError("Use three sheets and a new output file")
    with ZipFile(SAMPLE) as template, ZipFile(path, 'w') as output:
        workbook = ET.fromstring(template.read('xl/workbook.xml'))
        replacements = {}
        for i, (sheet, (name, table)) in enumerate(zip(workbook.findall('.//{*}sheet'), sheets.items()), 1):
            sheet.set("name", name)
            replacements[f'xl/worksheets/sheet{i}.xml'] = sheet_xml(table)
        replacements["xl/workbook.xml"] = ET.tostring(workbook)
        replacements["docProps/core.xml"] = (
            '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" '
            'xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Fictional inspection data</dc:title>'
            '<dc:creator>Demo generator</dc:creator></cp:coreProperties>')
        for name in template.namelist():
            content = replacements[name] if name in replacements else template.read(name)
            output.writestr(ZipInfo(name), content, compress_type=ZIP_DEFLATED)
