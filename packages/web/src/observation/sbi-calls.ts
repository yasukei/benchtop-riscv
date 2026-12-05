import { formatHex } from "../format.js";

type Argument = string | { readonly name: string; readonly format: "u64" | "physical" | "eid" };
type SbiFunction = readonly [name: string, explanation: string, ...args: Argument[]];
type SbiExtension = readonly [name: string, functions: readonly SbiFunction[]];

const timer: SbiFunction = [
  "set_timer",
  "Linux asks the firmware to raise a timer interrupt at the specified time.",
  { name: "stime_value (ticks)", format: "u64" },
];
const hartList = ["hart_mask", "hart_mask_base"] as const;
const hartRange = [...hartList, "start_addr", "size"] as const;
const counterList = ["counter_idx_base", "counter_idx_mask"] as const;
const sharedMemory = { name: "shmem_phys", format: "physical" } as const;

// RISC-V SBI specification v3.0, covering the standard extensions implemented
// by OpenSBI v1.7. Which extensions the firmware exposes depends on the platform.
// https://github.com/riscv-non-isa/riscv-sbi-doc/tree/v3.0/src
const extensions: ReadonlyMap<number, SbiExtension> = new Map([
  [
    0x10,
    [
      "Base",
      [
        ["get_spec_version", "Read the SBI specification version supported by the firmware."],
        ["get_impl_id", "Identify the SBI firmware implementation."],
        ["get_impl_version", "Read the firmware implementation's version."],
        [
          "probe_extension",
          "Ask the firmware whether it supports an SBI extension.",
          { name: "extension_id", format: "eid" },
        ],
        ["get_mvendorid", "Read the hart vendor ID."],
        ["get_marchid", "Read the hart architecture ID."],
        ["get_mimpid", "Read the hart implementation ID."],
      ],
    ],
  ],
  [0x54494d45, ["Timer (TIME)", [timer]]],
  [
    0x735049,
    [
      "IPI",
      [
        [
          "send_ipi",
          "Ask the firmware to send an interprocessor interrupt to the selected harts.",
          ...hartList,
        ],
      ],
    ],
  ],
  [
    0x52464e43,
    [
      "RFENCE",
      [
        [
          "remote_fence_i",
          "Synchronize instruction fetches with prior writes on the selected harts.",
          ...hartList,
        ],
        [
          "remote_sfence_vma",
          "Invalidate cached address translations on the selected harts.",
          ...hartRange,
        ],
        [
          "remote_sfence_vma_asid",
          "Invalidate cached address translations for an address-space ID.",
          ...hartRange,
          "asid",
        ],
        [
          "remote_hfence_gvma_vmid",
          "Invalidate cached guest-physical translations for a virtual machine ID.",
          ...hartRange,
          "vmid",
        ],
        [
          "remote_hfence_gvma",
          "Invalidate cached guest-physical translations on the selected harts.",
          ...hartRange,
        ],
        [
          "remote_hfence_vvma_asid",
          "Invalidate cached guest-virtual translations for an address-space ID.",
          ...hartRange,
          "asid",
        ],
        [
          "remote_hfence_vvma",
          "Invalidate cached guest-virtual translations on the selected harts.",
          ...hartRange,
        ],
      ],
    ],
  ],
  [
    0x48534d,
    [
      "HSM",
      [
        [
          "hart_start",
          "Start a hart at the specified supervisor-mode address.",
          "hartid",
          "start_addr",
          "opaque",
        ],
        ["hart_stop", "Stop the calling hart."],
        ["hart_get_status", "Read the current state of a hart.", "hartid"],
        [
          "hart_suspend",
          "Suspend the calling hart with the specified resume address and argument.",
          "suspend_type",
          "resume_addr",
          "opaque",
        ],
      ],
    ],
  ],
  [
    0x53525354,
    [
      "SRST",
      [
        [
          "system_reset",
          "Ask the firmware to shut down or reboot the system.",
          "reset_type",
          "reset_reason",
        ],
      ],
    ],
  ],
  [
    0x4442434e,
    [
      "DBCN",
      [
        [
          "debug_console_write",
          "Write a buffer to the firmware debug console.",
          "num_bytes",
          { name: "base_addr", format: "physical" },
        ],
        [
          "debug_console_read",
          "Read available debug console input into a buffer.",
          "num_bytes",
          { name: "base_addr", format: "physical" },
        ],
        ["debug_console_write_byte", "Write one byte to the firmware debug console.", "byte"],
      ],
    ],
  ],
  [
    0x504d55,
    [
      "PMU",
      [
        ["pmu_num_counters", "Read the number of performance counters."],
        ["pmu_counter_get_info", "Read the capabilities of a performance counter.", "counter_idx"],
        [
          "pmu_counter_config_matching",
          "Configure a performance counter to count an event.",
          ...counterList,
          "config_flags",
          "event_idx",
          { name: "event_data", format: "u64" },
        ],
        [
          "pmu_counter_start",
          "Start the selected performance counters.",
          ...counterList,
          "start_flags",
          { name: "initial_value", format: "u64" },
        ],
        [
          "pmu_counter_stop",
          "Stop the selected performance counters.",
          ...counterList,
          "stop_flags",
        ],
        [
          "pmu_counter_fw_read",
          "Read the low word of a firmware performance counter.",
          "counter_idx",
        ],
        [
          "pmu_counter_fw_read_hi",
          "Read the high word of a firmware performance counter.",
          "counter_idx",
        ],
        [
          "pmu_snapshot_set_shmem",
          "Set the shared memory address for performance counter snapshots.",
          sharedMemory,
          "flags",
        ],
        [
          "pmu_event_get_info",
          "Query performance events described in shared memory.",
          sharedMemory,
          "num_entries",
          "flags",
        ],
      ],
    ],
  ],
  [
    0x53555350,
    [
      "SUSP",
      [
        [
          "system_suspend",
          "Ask the firmware to suspend the system.",
          "sleep_type",
          "resume_addr",
          "opaque",
        ],
      ],
    ],
  ],
  [
    0x43505043,
    [
      "CPPC",
      [
        [
          "cppc_probe",
          "Query whether a collaborative processor performance control register is supported.",
          "cppc_reg_id",
        ],
        [
          "cppc_read",
          "Read the low word of a processor performance control register.",
          "cppc_reg_id",
        ],
        [
          "cppc_read_hi",
          "Read the high word of a processor performance control register.",
          "cppc_reg_id",
        ],
        [
          "cppc_write",
          "Write a processor performance control register.",
          "cppc_reg_id",
          { name: "val", format: "u64" },
        ],
      ],
    ],
  ],
  [
    0x44425452,
    [
      "DBTR",
      [
        [
          "debug_num_triggers",
          "Count hardware debug triggers that support the requested configuration.",
          "trig_tdata1",
        ],
        [
          "debug_set_shmem",
          "Set the shared memory address used for debug triggers.",
          sharedMemory,
          "flags",
        ],
        [
          "debug_read_triggers",
          "Copy debug trigger state into shared memory.",
          "trig_idx_base",
          "trig_count",
        ],
        [
          "debug_install_triggers",
          "Install the debug trigger configurations from shared memory.",
          "trig_count",
        ],
        [
          "debug_update_triggers",
          "Update installed debug triggers using shared memory.",
          "trig_count",
        ],
        [
          "debug_uninstall_triggers",
          "Remove the selected debug triggers.",
          "trig_idx_base",
          "trig_idx_mask",
        ],
        [
          "debug_enable_triggers",
          "Enable the selected debug triggers.",
          "trig_idx_base",
          "trig_idx_mask",
        ],
        [
          "debug_disable_triggers",
          "Disable the selected debug triggers.",
          "trig_idx_base",
          "trig_idx_mask",
        ],
      ],
    ],
  ],
  [
    0x46574654,
    [
      "FWFT",
      [
        ["fwft_set", "Configure a firmware feature.", "feature", "value", "flags"],
        ["fwft_get", "Read the current setting of a firmware feature.", "feature"],
      ],
    ],
  ],
  [
    0x535345,
    [
      "SSE",
      [
        [
          "sse_read_attrs",
          "Read supervisor software event attributes into memory.",
          "event_id",
          "base_attr_id",
          "attr_count",
          { name: "output_phys", format: "physical" },
        ],
        [
          "sse_write_attrs",
          "Set supervisor software event attributes from memory.",
          "event_id",
          "base_attr_id",
          "attr_count",
          { name: "input_phys", format: "physical" },
        ],
        [
          "sse_register",
          "Register a handler for a supervisor software event.",
          "event_id",
          "handler_entry_pc",
          "handler_entry_arg",
        ],
        ["sse_unregister", "Remove the handler for a supervisor software event.", "event_id"],
        ["sse_enable", "Enable delivery of a supervisor software event.", "event_id"],
        ["sse_disable", "Disable delivery of a supervisor software event.", "event_id"],
        [
          "sse_complete",
          "Tell the firmware that the current supervisor software event handler finished.",
        ],
        [
          "sse_inject",
          "Ask the firmware to inject a supervisor software event.",
          "event_id",
          "hart_id",
        ],
        ["sse_hart_unmask", "Allow the calling hart to receive supervisor software events."],
        ["sse_hart_mask", "Mask supervisor software events on the calling hart."],
      ],
    ],
  ],
  [
    0x4d505859,
    [
      "MPXY",
      [
        ["mpxy_get_shmem_size", "Read the shared memory size required for the message proxy."],
        [
          "mpxy_set_shmem",
          "Set the shared memory address used for message proxy calls.",
          sharedMemory,
          "flags",
        ],
        [
          "mpxy_get_channel_ids",
          "List the available message channels in shared memory.",
          "start_index",
        ],
        [
          "mpxy_read_attributes",
          "Read message channel attributes into shared memory.",
          "channel_id",
          "base_attribute_id",
          "attribute_count",
        ],
        [
          "mpxy_write_attributes",
          "Set message channel attributes from shared memory.",
          "channel_id",
          "base_attribute_id",
          "attribute_count",
        ],
        [
          "mpxy_send_message_with_response",
          "Send a message and wait for the response.",
          "channel_id",
          "message_id",
          "message_data_len",
        ],
        [
          "mpxy_send_message_without_response",
          "Send a message that expects no response.",
          "channel_id",
          "message_id",
          "message_data_len",
        ],
        [
          "mpxy_get_notification_events",
          "Retrieve pending notifications for a message channel.",
          "channel_id",
        ],
      ],
    ],
  ],
]);

// A legacy EID identifies the whole call. There is no FID and a6 is ignored.
const legacyCalls: readonly SbiFunction[] = [
  timer,
  ["console_putchar", "Write a byte to the firmware console.", "ch"],
  ["console_getchar", "Read a byte if input is available on the firmware console."],
  ["clear_ipi", "Clear a pending interprocessor interrupt on the calling hart."],
  [
    "send_ipi",
    "Send an interprocessor interrupt using the hart mask in guest memory.",
    "hart_mask_ptr",
  ],
  [
    "remote_fence_i",
    "Synchronize instruction fetches on the harts selected in guest memory.",
    "hart_mask_ptr",
  ],
  [
    "remote_sfence_vma",
    "Invalidate cached address translations on the harts selected in guest memory.",
    "hart_mask_ptr",
    "start",
    "size",
  ],
  [
    "remote_sfence_vma_asid",
    "Invalidate cached address translations for an address-space ID.",
    "hart_mask_ptr",
    "start",
    "size",
    "asid",
  ],
  ["shutdown", "Ask the firmware to shut down the system."],
];

const errors = [
  "SBI_SUCCESS",
  "SBI_ERR_FAILED",
  "SBI_ERR_NOT_SUPPORTED",
  "SBI_ERR_INVALID_PARAM",
  "SBI_ERR_DENIED",
  "SBI_ERR_INVALID_ADDRESS",
  "SBI_ERR_ALREADY_AVAILABLE",
  "SBI_ERR_ALREADY_STARTED",
  "SBI_ERR_ALREADY_STOPPED",
  "SBI_ERR_NO_SHMEM",
  "SBI_ERR_INVALID_STATE",
  "SBI_ERR_BAD_RANGE",
  "SBI_ERR_TIMEOUT",
  "SBI_ERR_IO",
  "SBI_ERR_DENIED_LOCKED",
] as const;

function describeExtension(id: number): string {
  const legacy = legacyCalls[id];
  return legacy ? `Legacy v0.1 ${legacy[0]}` : (extensions.get(id)?.[0] ?? formatHex(id));
}

function decodeArguments(args: readonly Argument[], registers: readonly number[]) {
  let index = 0;
  return args.map((arg) => {
    const low = registers[index++]!;
    if (typeof arg === "string") return { name: arg, value: formatHex(low) };
    if (arg.format === "eid") return { name: arg.name, value: describeExtension(low) };
    const high = registers[index++]!;
    const value = (BigInt(high) << 32n) | BigInt(low);
    return {
      name: arg.name,
      value: arg.format === "physical" ? `0x${value.toString(16)}` : value.toString(),
    };
  });
}

const rawArguments = ["a0", "a1", "a2", "a3", "a4", "a5"] as const;

/** Decode the a0–a7 words from an S-mode environment call on RV32. */
export function decodeSbiCall(registers: readonly number[]) {
  const extensionId = registers[7]!;
  const legacy = legacyCalls[extensionId];
  const functionId = registers[6]!;
  const entry = legacy ?? extensions.get(extensionId)?.[1][functionId];
  const [name, explanation, ...args] = entry ?? [
    `Function ${formatHex(functionId)}`,
    undefined,
    ...rawArguments,
  ];
  return {
    extensionId,
    functionId: legacy ? undefined : functionId,
    extension: legacy ? "Legacy SBI v0.1" : describeExtension(extensionId),
    name,
    explanation,
    args: decodeArguments(args, registers),
  };
}

export function decodeSbiResult(extensionId: number, a0: number, a1: number) {
  const signed = a0 | 0;
  if (!legacyCalls[extensionId]) {
    return { error: errors[-signed] ?? String(signed), value: formatHex(a1) };
  }

  // Pinned OpenSBI v1.7 updates only a0 for legacy calls (lib/sbi/sbi_ecall.c).
  if (extensionId === 2) {
    if (signed === -1) return { value: "-1 (no character available)" };
    if (signed >= 32 && signed <= 126) {
      return { value: `${signed} (${JSON.stringify(String.fromCharCode(signed))})` };
    }
  }
  return { value: String(signed) };
}
