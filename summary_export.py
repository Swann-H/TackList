# -*- coding: utf-8 -*-
"""摘要导出：DOCX / XLSX 生成器（纯标准库，零第三方依赖）。

输入为客户端 buildExportDocument() 产出的格式无关文档模型：
{
  meta: {title, rangeLabel, filenameBase, generatedAt},
  sections: [{key, title, note, tasks: [
      {index, title, completed, dateText, metaParts, notes, notesPlain, subtasks}
  ]}],
  stats: {total, completed, remaining, created, completionRate,
          focusCount, focusMinutes, trend: [{label, completedCount, dueCount, completionRate}]} | None,
  table: {columns: [{label, width, wrap}], rows: [[value, ...]]} | None
}

服务端只做序列化，不读取 data.json，也不参与任何锁与版本号逻辑。
"""

import io
import re
import zipfile
from datetime import datetime, timezone

MAX_TASKS = 5000
MAX_SUBTASKS = 50000

XML_HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
S_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
PKG_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'
CT_NS = 'http://schemas.openxmlformats.org/package/2006/content-types'


def _clean_text(value):
    """仅清理 XML 非法控制字符，保留换行与制表符。"""
    text = '' if value is None else str(value)
    text = text.replace('\r\n', '\n').replace('\r', '\n')
    return re.sub(r'[\x00-\x08\x0b\x0c\x0e-\x1f]', '', text)


def _esc(value):
    return (_clean_text(value)
            .replace('&', '&amp;')
            .replace('<', '&lt;')
            .replace('>', '&gt;')
            .replace('"', '&quot;')
            .replace("'", '&apos;'))


def safe_filename(name, extension):
    """下载文件名净化：去掉路径与 Windows 非法字符，限制长度。"""
    base = re.sub(r'[\\/:*?"<>|\x00-\x1f]', '_', str(name or '摘要')).strip('. ')
    # 客户端通常只传裸文件名；容错处理已带同名后缀的调用
    base = re.sub(r'\.(docx|xlsx|md|pdf)$', '', base, flags=re.I)
    if not base:
        base = '摘要'
    return base[:120] + '.' + extension


def _validate(doc):
    if not isinstance(doc, dict):
        raise ValueError('导出数据格式错误')
    sections = doc.get('sections') or []
    if not isinstance(sections, list):
        raise ValueError('sections 必须是数组')
    task_count = 0
    subtask_count = 0
    for section in sections:
        if not isinstance(section, dict):
            raise ValueError('section 格式错误')
        tasks = section.get('tasks') or []
        if not isinstance(tasks, list):
            raise ValueError('tasks 必须是数组')
        for task in tasks:
            if not isinstance(task, dict):
                raise ValueError('task 格式错误')
            task_count += 1
            if task_count > MAX_TASKS:
                raise ValueError('任务数量超过导出上限（%d）' % MAX_TASKS)
            subtasks = task.get('subtasks') or []
            if isinstance(subtasks, list):
                subtask_count += len(subtasks)
                if subtask_count > MAX_SUBTASKS:
                    raise ValueError('子任务数量超过导出上限（%d）' % MAX_SUBTASKS)
    return doc


def _generated_label(doc):
    value = (doc.get('meta') or {}).get('generatedAt')
    if not value:
        return ''
    try:
        dt = datetime.fromisoformat(str(value).replace('Z', '+00:00'))
        return dt.strftime('%Y-%m-%d %H:%M')
    except ValueError:
        return str(value)


# ==================== DOCX ====================

def _docx_run(text, bold=False, size=22, color=None):
    props = ''
    if bold:
        props += '<w:b/><w:bCs/>'
    if color:
        props += '<w:color w:val="%s"/>' % color
    props += '<w:sz w:val="%d"/><w:szCs w:val="%d"/>' % (size, size)
    body = ''
    for index, part in enumerate(_clean_text(text).split('\n')):
        if index:
            body += '<w:br/>'
        body += '<w:t xml:space="preserve">%s</w:t>' % _esc(part)
    return '<w:r><w:rPr>%s</w:rPr>%s</w:r>' % (props, body)


def _docx_paragraph(runs='', style=None, before=0, after=60, indent=None,
                    keep_next=False, align=None):
    props = ''
    if style:
        props += '<w:pStyle w:val="%s"/>' % style
    if keep_next:
        props += '<w:keepNext/>'
    props += '<w:spacing w:before="%d" w:after="%d" w:line="300" w:lineRule="auto"/>' % (before, after)
    if indent:
        props += '<w:ind w:left="%d"/>' % indent
    if align:
        props += '<w:jc w:val="%s"/>' % align
    return '<w:p><w:pPr>%s</w:pPr>%s</w:p>' % (props, runs)


def _docx_borders():
    edge = ('<w:%s w:val="single" w:sz="4" w:space="0" w:color="E5E7EB"/>')
    return ''.join(edge % name for name in ('top', 'left', 'bottom', 'right', 'insideH', 'insideV'))


def _docx_table(rows):
    if not rows:
        return ''
    column_count = max(len(row) for row in rows)
    total_width = 9000
    width = int(total_width / max(1, column_count))
    grid = ''.join('<w:gridCol w:w="%d"/>' % width for _ in range(column_count))
    xml = ('<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders>%s</w:tblBorders>'
           '</w:tblPr><w:tblGrid>%s</w:tblGrid>') % (_docx_borders(), grid)
    for row_index, row in enumerate(rows):
        cell_xml = ''
        for column_index in range(column_count):
            text = row[column_index] if column_index < len(row) else ''
            shade = '<w:shd w:val="clear" w:color="auto" w:fill="F3F4F6"/>' if row_index == 0 else ''
            cell_xml += ('<w:tc><w:tcPr><w:tcW w:w="%d" w:type="dxa"/>%s</w:tcPr>%s</w:tc>'
                         % (width, shade,
                            _docx_paragraph(_docx_run(text, bold=(row_index == 0), size=18), after=20)))
        xml += '<w:tr>%s</w:tr>' % cell_xml
    return xml + '</w:tbl>'


def _docx_document_xml(doc):
    meta = doc.get('meta') or {}
    title = meta.get('title') or '摘要'
    range_label = meta.get('rangeLabel') or ''
    generated = _generated_label(doc)

    body = _docx_paragraph(_docx_run(title, bold=True, size=40), style='Title', after=60)
    subtitle = range_label + (' ｜ 导出时间 ' + generated if generated else '')
    if subtitle.strip(' ｜'):
        body += _docx_paragraph(_docx_run(subtitle, size=18, color='6B7280'), after=200)

    stats = doc.get('stats')
    if stats:
        body += _docx_paragraph(_docx_run('统计概览', bold=True, size=28), style='Heading1',
                                before=120, after=80, keep_next=True)
        body += _docx_table([
            ['指标', '数值'],
            ['已完成', '%s / %s（%s%%）' % (stats.get('completed', 0), stats.get('total', 0),
                                        stats.get('completionRate', 0))],
            ['剩余待办', str(stats.get('remaining', 0))],
            ['新增任务', str(stats.get('created', 0))],
            ['专注', '%s 次 / %s 分钟' % (stats.get('focusCount', 0), stats.get('focusMinutes', 0))]
        ])
        trend = stats.get('trend') or []
        if trend:
            rows = [['日期', '完成数', '到期数', '完成率']]
            for day in trend:
                rate = day.get('completionRate')
                rows.append([
                    str(day.get('label', '')),
                    str(day.get('completedCount', 0)),
                    str(day.get('dueCount', 0)),
                    '-' if rate is None else '%s%%' % rate
                ])
            body += _docx_table(rows)
        body += _docx_paragraph('', after=60)

    sections = doc.get('sections') or []
    if not sections:
        body += _docx_paragraph(_docx_run('暂无符合条件的任务。', size=21, color='9CA3AF'))
    for section in sections:
        heading = section.get('title') or '未命名分组'
        note = section.get('note')
        heading_text = heading + ('（%s）' % note if note else '')
        body += _docx_paragraph(_docx_run(heading_text, bold=True, size=28), style='Heading1',
                                before=180, after=80, keep_next=True)
        tasks = section.get('tasks') or []
        for task in tasks:
            title_prefix = ''
            if task.get('index') not in (None, ''):
                title_prefix = '%s. ' % task.get('index')
            body += _docx_paragraph(_docx_run(title_prefix + (task.get('title') or ''), bold=True, size=21),
                                    after=20, keep_next=True)
            meta_parts = task.get('metaParts') or []
            if meta_parts:
                body += _docx_paragraph(_docx_run(' ｜ '.join(str(part) for part in meta_parts),
                                                  size=18, color='6B7280'), after=20)
            notes = task.get('notesPlain')
            if notes:
                body += _docx_paragraph(_docx_run(notes, size=19), indent=240, after=30)
            for subtask in task.get('subtasks') or []:
                mark = '[x]' if subtask.get('completed') else '[ ]'
                body += _docx_paragraph(_docx_run(mark + ' ' + str(subtask.get('text') or ''),
                                                  size=18, color='6B7280'), indent=360, after=10)

    body += _docx_paragraph(_docx_run('由 TackList 导出', size=16, color='9CA3AF'),
                            align='center', before=240)

    sect = ('<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>'
            '<w:pgMar w:top="1247" w:right="1134" w:bottom="1247" w:left="1134" '
            'w:header="708" w:footer="708" w:gutter="0"/></w:sectPr>')
    return (XML_HEADER +
            '<w:document xmlns:w="%s"><w:body>%s%s</w:body></w:document>' % (W_NS, body, sect))


def _docx_styles_xml():
    return (XML_HEADER +
            '<w:styles xmlns:w="%s">' % W_NS +
            '<w:docDefaults><w:rPrDefault><w:rPr>'
            '<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="微软雅黑"/>'
            '<w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:rPrDefault>'
            '<w:pPrDefault><w:pPr><w:spacing w:after="60" w:line="300" w:lineRule="auto"/></w:pPr></w:pPrDefault>'
            '</w:docDefaults>' +
            '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
            '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/>'
            '<w:basedOn w:val="Normal"/><w:qFormat/>'
            '<w:pPr><w:spacing w:after="60"/></w:pPr>'
            '<w:rPr><w:b/><w:sz w:val="40"/><w:szCs w:val="40"/></w:rPr></w:style>' +
            '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/>'
            '<w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>'
            '<w:pPr><w:keepNext/><w:spacing w:before="180" w:after="80"/><w:outlineLvl w:val="0"/></w:pPr>'
            '<w:rPr><w:b/><w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr></w:style>' +
            '</w:styles>')


def _docx_core_xml(doc):
    meta = doc.get('meta') or {}
    title = _esc(meta.get('title') or '摘要')
    now = datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
    return (XML_HEADER +
            '<cp:coreProperties '
            'xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" '
            'xmlns:dc="http://purl.org/dc/elements/1.1/" '
            'xmlns:dcterms="http://purl.org/dc/terms/" '
            'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
            '<dc:title>%s</dc:title><dc:creator>TackList</dc:creator>' % title +
            '<cp:lastModifiedBy>TackList</cp:lastModifiedBy>' +
            '<dcterms:created xsi:type="dcterms:W3CDTF">%s</dcterms:created>' % now +
            '<dcterms:modified xsi:type="dcterms:W3CDTF">%s</dcterms:modified>' % now +
            '</cp:coreProperties>')


def _docx_app_xml():
    return (XML_HEADER +
            '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" '
            'xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">'
            '<Application>TackList</Application></Properties>')


def build_docx(doc):
    _validate(doc)
    content_types = (XML_HEADER +
                     '<Types xmlns="%s">' % CT_NS +
                     '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
                     '<Default Extension="xml" ContentType="application/xml"/>'
                     '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
                     '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
                     '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'
                     '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>'
                     '</Types>')
    root_rels = (XML_HEADER +
                 '<Relationships xmlns="%s">' % PKG_REL_NS +
                 '<Relationship Id="rId1" Type="%s/officeDocument" Target="word/document.xml"/>' % R_NS +
                 '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
                 '<Relationship Id="rId3" Type="%s/extended-properties" Target="docProps/app.xml"/>' % R_NS +
                 '</Relationships>')
    document_rels = (XML_HEADER +
                     '<Relationships xmlns="%s">' % PKG_REL_NS +
                     '<Relationship Id="rId1" Type="%s/styles" Target="styles.xml"/>' % R_NS +
                     '</Relationships>')

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, 'w', zipfile.ZIP_DEFLATED) as archive:
        archive.writestr('[Content_Types].xml', content_types)
        archive.writestr('_rels/.rels', root_rels)
        archive.writestr('word/document.xml', _docx_document_xml(doc))
        archive.writestr('word/styles.xml', _docx_styles_xml())
        archive.writestr('word/_rels/document.xml.rels', document_rels)
        archive.writestr('docProps/core.xml', _docx_core_xml(doc))
        archive.writestr('docProps/app.xml', _docx_app_xml())
    return buffer.getvalue()


# ==================== XLSX ====================

def _column_letter(index):
    """1-based 列号 → Excel 列字母。"""
    letters = ''
    while index > 0:
        index, remainder = divmod(index - 1, 26)
        letters = chr(65 + remainder) + letters
    return letters


def _xlsx_cell(reference, value, style_id):
    if isinstance(value, bool):
        value = '是' if value else '否'
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return '<c r="%s" s="%d"><v>%s</v></c>' % (reference, style_id, value)
    text = _esc('' if value is None else value).replace('\n', '&#10;')
    return ('<c r="%s" t="inlineStr" s="%d"><is><t xml:space="preserve">%s</t></is></c>'
            % (reference, style_id, text))


def _xlsx_sheet_xml(rows, widths, freeze_header=True, autofilter=True):
    max_columns = max([len(row) for row in rows] or [1])
    column_xml = ''
    for index in range(max_columns):
        width = widths[index] if index < len(widths) else 14
        try:
            width = max(6, min(80, float(width)))
        except (TypeError, ValueError):
            width = 14
        column_xml += ('<col min="%d" max="%d" width="%s" customWidth="1"/>'
                       % (index + 1, index + 1, width))

    row_xml = ''
    for row_index, row in enumerate(rows, start=1):
        cells = ''
        for column_index in range(len(row)):
            value, style_id = row[column_index]
            reference = '%s%d' % (_column_letter(column_index + 1), row_index)
            cells += _xlsx_cell(reference, value, style_id)
        row_xml += '<row r="%d">%s</row>' % (row_index, cells)

    dimension = 'A1:%s%d' % (_column_letter(max_columns), max(1, len(rows)))
    sheet_views = ''
    if freeze_header:
        sheet_views = ('<sheetViews><sheetView workbookViewId="0">'
                       '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>'
                       '<selection pane="bottomLeft" activeCell="A2" sqref="A2"/>'
                       '</sheetView></sheetViews>')
    filter_xml = '<autoFilter ref="%s"/>' % dimension if autofilter and rows else ''
    return (XML_HEADER +
            '<worksheet xmlns="%s">' % S_NS +
            '<dimension ref="%s"/>' % dimension +
            sheet_views +
            '<sheetFormatPr defaultRowHeight="15"/>' +
            '<cols>%s</cols><sheetData>%s</sheetData>' % (column_xml, row_xml) +
            filter_xml +
            '</worksheet>')


def _xlsx_styles_xml():
    return (XML_HEADER +
            '<styleSheet xmlns="%s">' % S_NS +
            '<fonts count="3">'
            '<font><sz val="11"/><name val="Calibri"/><family val="2"/></font>'
            '<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/><family val="2"/></font>'
            '<font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font>'
            '</fonts>'
            '<fills count="3">'
            '<fill><patternFill patternType="none"/></fill>'
            '<fill><patternFill patternType="gray125"/></fill>'
            '<fill><patternFill patternType="solid"><fgColor rgb="FF4472C4"/><bgColor indexed="64"/></patternFill></fill>'
            '</fills>'
            '<borders count="2">'
            '<border><left/><right/><top/><bottom/><diagonal/></border>'
            '<border><left style="thin"><color rgb="FFE5E7EB"/></left>'
            '<right style="thin"><color rgb="FFE5E7EB"/></right>'
            '<top style="thin"><color rgb="FFE5E7EB"/></top>'
            '<bottom style="thin"><color rgb="FFE5E7EB"/></bottom><diagonal/></border>'
            '</borders>'
            '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
            '<cellXfs count="4">'
            '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
            '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" '
            'applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>'
            '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1">'
            '<alignment vertical="top" wrapText="1"/></xf>'
            '<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>'
            '</cellXfs>'
            '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
            '</styleSheet>')


def _safe_sheet_name(name, used):
    cleaned = re.sub(r'[\[\]:*?/\\]', ' ', str(name or 'Sheet'))
    cleaned = cleaned.strip()[:31] or 'Sheet'
    candidate = cleaned
    sequence = 2
    while candidate in used:
        suffix = '(%d)' % sequence
        candidate = cleaned[:31 - len(suffix)] + suffix
        sequence += 1
    used.add(candidate)
    return candidate


def _xlsx_detail_sheet(doc):
    table = doc.get('table') or {}
    columns = table.get('columns') or []
    rows = table.get('rows') or []
    if not columns:
        columns = [{'label': '标题', 'width': 40, 'wrap': True}]
        rows = []
        for section in doc.get('sections') or []:
            for task in section.get('tasks') or []:
                rows.append([task.get('title') or ''])

    header = [(str(column.get('label') or ''), 1) for column in columns]
    widths = [column.get('width') or 14 for column in columns]
    body = []
    for row in rows:
        body.append([(value, 2) for value in row])
    return _xlsx_sheet_xml([header] + body, widths, freeze_header=True, autofilter=True)


def _xlsx_stats_sheet(doc):
    stats = doc.get('stats') or {}
    rows = [
        [('指标', 1), ('数值', 1)],
        [('已完成', 3), ('%s / %s（%s%%）' % (stats.get('completed', 0), stats.get('total', 0),
                                          stats.get('completionRate', 0)), 2)],
        [('剩余待办', 3), (stats.get('remaining', 0), 2)],
        [('新增任务', 3), (stats.get('created', 0), 2)],
        [('专注', 3), ('%s 次 / %s 分钟' % (stats.get('focusCount', 0), stats.get('focusMinutes', 0)), 2)],
        [('', 0)]
    ]
    trend = stats.get('trend') or []
    if trend:
        rows.append([('日期', 1), ('完成数', 1), ('到期数', 1), ('完成率', 1)])
        for day in trend:
            rate = day.get('completionRate')
            rows.append([
                (str(day.get('label', '')), 2),
                (day.get('completedCount', 0), 2),
                (day.get('dueCount', 0), 2),
                ('-' if rate is None else '%s%%' % rate, 2)
            ])
    return _xlsx_sheet_xml(rows, [16, 20, 14, 14], freeze_header=False, autofilter=False)


def build_xlsx(doc):
    _validate(doc)
    used_names = set()
    sheets = [(_safe_sheet_name('任务明细', used_names), _xlsx_detail_sheet(doc))]
    if doc.get('stats'):
        sheets.append((_safe_sheet_name('统计概览', used_names), _xlsx_stats_sheet(doc)))

    sheet_entries = ''
    workbook_rels = (XML_HEADER +
                     '<Relationships xmlns="%s">' % PKG_REL_NS)
    content_overrides = ''
    archive_items = []
    for index, (name, sheet_xml) in enumerate(sheets, start=1):
        sheet_entries += ('<sheet name="%s" sheetId="%d" r:id="rId%d"/>'
                          % (_esc(name), index, index))
        workbook_rels += ('<Relationship Id="rId%d" Type="%s/worksheet" Target="worksheets/sheet%d.xml"/>'
                          % (index, R_NS, index))
        content_overrides += ('<Override PartName="/xl/worksheets/sheet%d.xml" '
                              'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
                              % index)
        archive_items.append(('xl/worksheets/sheet%d.xml' % index, sheet_xml))
    styles_rel_id = len(sheets) + 1
    workbook_rels += ('<Relationship Id="rId%d" Type="%s/styles" Target="styles.xml"/>'
                      % (styles_rel_id, R_NS))
    workbook_rels += '</Relationships>'

    workbook = (XML_HEADER +
                '<workbook xmlns="%s" xmlns:r="%s"><sheets>%s</sheets></workbook>'
                % (S_NS, R_NS, sheet_entries))
    content_types = (XML_HEADER +
                     '<Types xmlns="%s">' % CT_NS +
                     '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
                     '<Default Extension="xml" ContentType="application/xml"/>'
                     '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
                     + content_overrides +
                     '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
                     '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'
                     '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>'
                     '</Types>')
    root_rels = (XML_HEADER +
                 '<Relationships xmlns="%s">' % PKG_REL_NS +
                 '<Relationship Id="rId1" Type="%s/officeDocument" Target="xl/workbook.xml"/>' % R_NS +
                 '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
                 '<Relationship Id="rId3" Type="%s/extended-properties" Target="docProps/app.xml"/>' % R_NS +
                 '</Relationships>')
    core = (XML_HEADER +
            '<cp:coreProperties '
            'xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" '
            'xmlns:dc="http://purl.org/dc/elements/1.1/" '
            'xmlns:dcterms="http://purl.org/dc/terms/" '
            'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
            '<dc:title>%s</dc:title><dc:creator>TackList</dc:creator>' % _esc((doc.get('meta') or {}).get('title') or '摘要') +
            '</cp:coreProperties>')

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, 'w', zipfile.ZIP_DEFLATED) as archive:
        archive.writestr('[Content_Types].xml', content_types)
        archive.writestr('_rels/.rels', root_rels)
        archive.writestr('xl/workbook.xml', workbook)
        archive.writestr('xl/_rels/workbook.xml.rels', workbook_rels)
        archive.writestr('xl/styles.xml', _xlsx_styles_xml())
        for path, content in archive_items:
            archive.writestr(path, content)
        archive.writestr('docProps/core.xml', core)
        archive.writestr('docProps/app.xml', _docx_app_xml())
    return buffer.getvalue()
