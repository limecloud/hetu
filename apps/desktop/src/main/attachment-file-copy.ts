import {createHash, randomUUID} from "node:crypto";
import {execFile} from "node:child_process";
import {open, rename, rm} from "node:fs/promises";
import path from "node:path";
import {attachmentImageMime,attachmentLimits,validateAttachments} from "../shared/session-attachments.ts";

function verifiedCopy(ref: unknown, bytes: unknown) {
  const attachment = validateAttachments([ref])[0];
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== attachment.byte_length)
    throw Error("附件字节与固定引用不同。");
  const contents = Buffer.from(bytes);
  if (createHash("sha256").update(contents).digest("hex") !== attachment.sha256)
    throw Error("附件字节与固定摘要不同。");
  return {attachment,contents};
}

// ImageIO 只读取标准输入，按首图方向生成副本，不传入文件路径。
const imageScript = `
ObjC.import('Foundation');
ObjC.import('ImageIO');
const source = $.CGImageSourceCreateWithData($.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile,null);
const type = ObjC.unwrap(ObjC.castRefToObject($.CGImageSourceGetType(source)));
if (type !== 'public.heic' && type !== 'public.tiff') throw Error('format');
const image = $.CGImageSourceCreateThumbnailAtIndex(source,0,$({kCGImageSourceCreateThumbnailFromImageAlways:true,kCGImageSourceThumbnailMaxPixelSize:4096,kCGImageSourceCreateThumbnailWithTransform:true}));
const data = $.NSMutableData.data;
const destination = $.CGImageDestinationCreateWithData(data,$('public.jpeg'),1,null);
$.CGImageDestinationAddImage(destination,image,null);
if ($.CGImageDestinationFinalize(destination)) $.NSFileHandle.fileHandleWithStandardOutput.writeData(data);`;

export async function convertAttachmentImage(ref: unknown, bytes: unknown) {
  const {attachment,contents}=verifiedCopy(ref,bytes);
  if(process.platform!=="darwin"||!/\.(heic|tiff?)$/i.test(attachment.name)||!contents.length)throw Error("仅支持 macOS 上的 HEIC 和 TIFF 图片。");
  const header=contents.toString("latin1",0,12);
  if(!(/\.heic$/i.test(attachment.name)?header.slice(4,8)==="ftyp":/^(II\x2a\x00|MM\x00\x2a)/.test(header)))throw Error("附件格式与扩展名不符。");
  const {output}=await renderAttachment(contents,imageScript,"image/jpeg");
  return output;
}

const pdfScript=`
ObjC.import('Foundation');ObjC.import('PDFKit');ObjC.import('AppKit');
function run(args){
 const doc=$.PDFDocument.alloc.initWithData($.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile);
 const page=Number(args[0]);
 if(!doc.pageCount||page>doc.pageCount||doc.isLocked) throw Error('page');
 const image=doc.pageAtIndex(page-1).thumbnailOfSizeForBox($.NSMakeSize(2048,2048),1);
 const bitmap=$.NSBitmapImageRep.imageRepWithData(image.TIFFRepresentation);
 console.log(doc.pageCount);
 $.NSFileHandle.fileHandleWithStandardOutput.writeData(bitmap.representationUsingTypeProperties(4,$({})));
}`;

export async function attachmentPdfPage(ref:unknown,bytes:unknown,page:number){
  const {attachment,contents}=verifiedCopy(ref,bytes);
  if(process.platform!=="darwin"||!Number.isSafeInteger(page)||page<1||!(/\.pdf$/i.test(attachment.name)||attachment.mime_type==="application/pdf")||contents.toString("latin1",0,5)!=="%PDF-")throw Error("PDF 文件或页码无效。");
  const {output,diagnostic}=await renderAttachment(contents,pdfScript,"image/png",[String(page)]);
  const pages=Number(diagnostic.trim().split("\n").at(-1));
  if(!Number.isSafeInteger(pages)||pages<page)throw Error("无法核对 PDF 页数。");
  return {pages,bytes:output};
}

function renderAttachment(contents:Buffer,script:string,mime:string,args:string[]=[]){
  return new Promise<{output:Uint8Array;diagnostic:string}>((resolve,reject)=>{
    const fail=()=>reject(Error("无法生成图片，请保存原附件。"));
    const child=execFile("/usr/bin/osascript",["-l","JavaScript","-e",script,...args],{encoding:"buffer",timeout:15000,maxBuffer:attachmentLimits.file},(error,output,stderr)=>{
      if(error||attachmentImageMime(output)!==mime)return fail();
      resolve({output:new Uint8Array(output),diagnostic:stderr.toString()});
    });
    child.stdin!.on("error",fail).end(contents);
  });
}

export async function saveAttachmentCopy(ref: unknown, bytes: unknown, choose: (name: string) => Promise<string | undefined>) {
  const {attachment,contents}=verifiedCopy(ref,bytes);

  const target = await choose(attachment.name);
  if (!target) return false;
  const temporary = path.join(path.dirname(target), ".hetu-attachment-" + randomUUID() + ".tmp");
  const file = await open(temporary, "wx", 0o600);
  try {
    await file.writeFile(contents);
    await file.sync();
    await file.close();
    await rename(temporary, target);
    return true;
  } catch (error) {
    await file.close().catch(() => {});
    await rm(temporary, {force: true});
    throw error;
  }
}
