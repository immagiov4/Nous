import { PDFParse } from 'pdf-parse';
import { inspectPdfTextPages, PDF_PAGE_LOAD_OPTIONS } from './pdfPageProcessing.mjs';

let parser;
// The parent sends the document once and owns task deadlines, including SIGKILL on timeout.
process.on('message', async ({ bytes, task, close }) => {
  // The process owns the parser and the OS releases its resources on exit.
  if (close) process.exit(0);

  let response;
  try {
    parser ??= new PDFParse({ data: Buffer.from(bytes, 'base64'), ...PDF_PAGE_LOAD_OPTIONS });
    if (task.kind === 'inspect') {
      response = { result: await inspectPdfTextPages(parser, task.extracted) };
    } else {
      // PDFParse cleans up each PDF.js page after taking its screenshot.
      const rendered = await parser.getScreenshot({
        partial: [task.pageNumber],
        desiredWidth: task.width,
        imageBuffer: false,
      });
      const page = rendered.pages[0];
      if (!page) throw new Error('PDF page renderer returned no page.');
      response = { result: { dataUrl: page.dataUrl, width: page.width, height: page.height } };
    }
  } catch {
    response = { error: true };
  }
  process.send(response);
});
