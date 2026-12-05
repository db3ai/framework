import { setBuiltInFileViewers, type FileViewer } from './fileViewers';
import CsvViewer, { viewer as csv } from './viewers/CsvViewer.vue';
import DiagramViewer, { viewer as diagram } from './viewers/DiagramViewer.vue';
import ExcelViewer, { viewer as excel } from './viewers/ExcelViewer.vue';
import ImageViewer, { viewer as image } from './viewers/ImageViewer.vue';
import MarkdownViewer, { viewer as markdown } from './viewers/MarkdownViewer.vue';
import PageViewer, { viewer as page } from './viewers/PageViewer.vue';
import PdfViewer, { viewer as pdf } from './viewers/PdfViewer.vue';
import TextViewer, { viewer as text } from './viewers/TextViewer.vue';
import WordViewer, { viewer as word } from './viewers/WordViewer.vue';

/**
 * The viewers every file preview has. Each is one file in `viewers/` that names what it
 * matches; a new file type is a new viewer file and one line here. Text comes last, since it
 * takes any `text/*` file the others leave.
 */
export const builtInViewers: FileViewer[] = [
	{ ...markdown, component: MarkdownViewer },
	{ ...page, component: PageViewer },
	{ ...image, component: ImageViewer },
	{ ...diagram, component: DiagramViewer },
	{ ...csv, component: CsvViewer },
	{ ...excel, component: ExcelViewer },
	{ ...word, component: WordViewer },
	{ ...pdf, component: PdfViewer },
	{ ...text, component: TextViewer },
];

setBuiltInFileViewers(builtInViewers);
