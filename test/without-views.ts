import koffi from "koffi";

/** Fails every test whose code makes an ArrayBuffer over C's memory; `copyBytesAt` says what one costs on Windows. */
koffi.view = () => {
  throw new Error("koffi.view makes an ArrayBuffer over C's memory: copy the bytes with copyBytesAt");
};
