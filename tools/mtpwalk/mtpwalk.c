// mtpwalk: list and copy files on an MTP device (an Android phone or a DJI RC
// controller) folder by folder.
//
//   mtpwalk list [maxdepth]              print every folder/file path
//   mtpwalk get <path-prefix> <outdir>   copy files whose path starts with prefix
//
// MTP_SINCE=<unix seconds> limits `get` to files modified since then.
//
// Build (macOS, `brew install libmtp`):
//
//   cc -O1 -o tools/mtpwalk/mtpwalk tools/mtpwalk/mtpwalk.c $(pkg-config --cflags --libs libmtp)
//
// Why not libmtp's own mtp-files / mtp-folders: they ask for every object at
// once, which Android doesn't answer. This opens the device uncached and lists
// one folder at a time.
//
// DJI RC (RM330), DJI Fly flight records:
//
//   mtpwalk get "/Internal shared storage/" ~/dji-rc
//
// copies the DJIFlightRecord_*.txt files at the root of internal storage and
// the MCDatFlightRecords/ aircraft logs (flattened into outdir). The RC's MTP
// is flaky: about every other connection lists nothing; unplug and replug.
// It answers listings of empty folders with no data, which libmtp reports as
// "PTP Data Expected"; that's harmless. Its Android/ folder is hidden.
#include <libmtp.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

static LIBMTP_mtpdevice_t *dev;
static int maxdepth = 6;
static const char *prefix = NULL;
static const char *outdir = NULL;
static int copied = 0;

static void walk(uint32_t storage, uint32_t parent, const char *path, int depth) {
  LIBMTP_file_t *files = LIBMTP_Get_Files_And_Folders(dev, storage, parent);
  if (!files) {
    fprintf(stderr, "(empty or error listing %s)\n", path);
    LIBMTP_Dump_Errorstack(dev);
    LIBMTP_Clear_Errorstack(dev);
  }
  for (LIBMTP_file_t *f = files; f != NULL;) {
    char p[4096];
    snprintf(p, sizeof p, "%s/%s", path, f->filename);
    int isdir = f->filetype == LIBMTP_FILETYPE_FOLDER;
    if (!prefix) {
      printf("%s%s\t%llu\n", p, isdir ? "/" : "", (unsigned long long)f->filesize);
    } else if (!isdir && strncmp(p, prefix, strlen(prefix)) == 0 &&
               (!getenv("MTP_SINCE") || f->modificationdate >= atol(getenv("MTP_SINCE")))) {
      char out[4096];
      snprintf(out, sizeof out, "%s/%s", outdir, f->filename);
      if (LIBMTP_Get_File_To_File(dev, f->item_id, out, NULL, NULL) == 0) {
        printf("copied %s (%llu)\n", p, (unsigned long long)f->filesize);
        copied++;
      } else {
        printf("FAILED %s\n", p);
        LIBMTP_Dump_Errorstack(dev);
        LIBMTP_Clear_Errorstack(dev);
      }
    }
    // descend: always when listing (to maxdepth); when copying, only into
    // folders on the way to (or inside) the prefix
    if (isdir && depth < maxdepth) {
      size_t n = strlen(p);
      int on_path = !prefix || strncmp(p, prefix, n < strlen(prefix) ? n : strlen(prefix)) == 0;
      if (on_path) walk(storage, f->item_id, p, depth + 1);
    }
    LIBMTP_file_t *next = f->next;
    LIBMTP_destroy_file_t(f);
    f = next;
  }
}

int main(int argc, char **argv) {
  if (argc < 2) {
    fprintf(stderr, "usage: mtpwalk list [maxdepth] | get <path-prefix> <outdir>\n");
    return 2;
  }
  if (strcmp(argv[1], "list") == 0) {
    if (argc > 2) maxdepth = atoi(argv[2]);
  } else if (strcmp(argv[1], "get") == 0 && argc == 4) {
    prefix = argv[2];
    outdir = argv[3];
    maxdepth = 32;
    mkdir(outdir, 0755);
  } else {
    fprintf(stderr, "bad arguments\n");
    return 2;
  }

  LIBMTP_Init();
  LIBMTP_raw_device_t *raw;
  int nraw = 0;
  if (LIBMTP_Detect_Raw_Devices(&raw, &nraw) != LIBMTP_ERROR_NONE || nraw < 1) {
    fprintf(stderr, "no MTP device\n");
    return 1;
  }
  // uncached: Android needs folder-by-folder listing
  dev = LIBMTP_Open_Raw_Device_Uncached(&raw[0]);
  if (!dev) {
    fprintf(stderr, "no MTP device\n");
    return 1;
  }
  LIBMTP_Get_Storage(dev, LIBMTP_STORAGE_SORTBY_NOTSORTED);
  for (LIBMTP_devicestorage_t *s = dev->storage; s != NULL; s = s->next) {
    char root[512];
    snprintf(root, sizeof root, "/%s", s->StorageDescription ? s->StorageDescription : "storage");
    if (!prefix) printf("%s/\t(storage, %llu free)\n", root, (unsigned long long)s->FreeSpaceInBytes);
    walk(s->id, LIBMTP_FILES_AND_FOLDERS_ROOT, root, 0);
  }
  if (prefix) printf("%d files copied to %s\n", copied, outdir);
  LIBMTP_Release_Device(dev);
  return 0;
}
