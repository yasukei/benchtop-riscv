/* Measure the OpenSBI generic platform's default allocation for the virt DTB. */
#include <sbi/sbi_bitops.h>
#include <sbi/sbi_heap.h>
#include <sbi/sbi_platform.h>
#include <sbi/sbi_tlb.h>

#define HART_COUNT 1

/* Use symbol sizes so the builder can read the values without executing RV32 code. */
char hart_count[HART_COUNT];
char stack_bytes[HART_COUNT * SBI_PLATFORM_DEFAULT_HART_STACK_SIZE];
char heap_bytes[BIT_ALIGN(SBI_PLATFORM_DEFAULT_HEAP_SIZE(HART_COUNT) +
                          SBI_TLB_INFO_SIZE * HART_COUNT * HART_COUNT,
                          HEAP_BASE_ALIGN)];
