export const ULT_MENU_TREE = [
  {
    id: 'group-profile',
    label: 'Profile',
    icon: 'user',
    defaultOpen: true,
    children: [
      {
        id: 'profile-mahasiswa',
        label: 'Profile Mahasiswa',
        type: 'item',
        icon: 'profile-doc',
        breadcrumb: ['Profile', 'Profile Mahasiswa'],
      },
    ],
  },
  {
    id: 'group-layanan-persuratan',
    label: 'Layanan Persuratan',
    icon: 'persuratan',
    defaultOpen: true,
    children: [
      {
        id: 'folder-persuratan',
        label: 'Persuratan',
        type: 'folder',
        defaultOpen: true,
        children: [
          {
            id: 'surat-pengantar-magang',
            label: 'Pengajuan Surat Pengantar Magang',
            type: 'item',
            icon: 'doc',
            breadcrumb: ['Layanan Persuratan', 'Persuratan', 'Pengajuan Surat Pengantar Magang'],
          },
          {
            id: 'surat-pengantar-penelitian',
            label: 'Pengajuan Surat Pengantar Penelitian',
            type: 'item',
            icon: 'doc',
            breadcrumb: ['Layanan Persuratan', 'Persuratan', 'Pengajuan Surat Pengantar Penelitian'],
          },
          {
            id: 'surat-aktif',
            label: 'Pengajuan Surat Aktif',
            type: 'item',
            icon: 'doc',
            breadcrumb: ['Layanan Persuratan', 'Persuratan', 'Pengajuan Surat Aktif'],
          },
          {
            id: 'surat-expert-judgement',
            label: 'Pengajuan Surat Expert Judgement',
            type: 'item',
            icon: 'doc',
            breadcrumb: ['Layanan Persuratan', 'Persuratan', 'Pengajuan Surat Expert Judgement'],
          },
          {
            id: 'surat-kegiatan',
            label: 'Pengajuan Surat Kegiatan',
            type: 'folder',
            selectable: true,
            defaultOpen: false,
            breadcrumb: ['Layanan Persuratan', 'Persuratan', 'Pengajuan Surat Kegiatan'],
            children: [],
          },
        ],
      },
    ],
  },
  {
    id: 'group-layanan-sidang',
    label: 'Layanan Sidang',
    icon: 'sidang',
    defaultOpen: true,
    children: [
      {
        id: 'folder-sidang-proposal',
        label: 'Sidang Proposal',
        type: 'folder',
        defaultOpen: true,
        children: [
          {
            id: 'pendaftaran-bimbingan-proposal',
            label: 'Pendaftaran Bimbingan Proposal',
            type: 'item',
            icon: 'doc',
            breadcrumb: ['Layanan Sidang', 'Sidang Proposal', 'Pendaftaran Bimbingan Proposal'],
          },
          {
            id: 'logbook-bimbingan-proposal',
            label: 'Logbook Bimbingan Proposal',
            type: 'item',
            icon: 'doc',
            breadcrumb: ['Layanan Sidang', 'Sidang Proposal', 'Logbook Bimbingan Proposal'],
          },
          {
            id: 'pendaftaran-sidang-proposal',
            label: 'Pendaftaran Sidang Proposal',
            type: 'item',
            icon: 'doc',
            breadcrumb: ['Layanan Sidang', 'Sidang Proposal', 'Pendaftaran Sidang Proposal'],
          },
          {
            id: 'penyerahan-berkas-sidang-proposal',
            label: 'Penyerahan Berkas Sidang Proposal',
            type: 'item',
            icon: 'doc',
            breadcrumb: ['Layanan Sidang', 'Sidang Proposal', 'Penyerahan Berkas Sidang Proposal'],
          },
          {
            id: 'informasi-sidang-proposal',
            label: 'Informasi Sidang Proposal',
            type: 'item',
            icon: 'doc',
            breadcrumb: ['Layanan Sidang', 'Sidang Proposal', 'Informasi Sidang Proposal'],
          },
        ],
      },
      {
        id: 'folder-sidang-akhir',
        label: 'Sidang Akhir',
        type: 'folder',
        defaultOpen: true,
        children: [
          {
            id: 'pendaftaran-bimbingan-akhir',
            label: 'Pendaftaran Bimbingan Akhir',
            type: 'item',
            icon: 'doc',
            breadcrumb: ['Layanan Sidang', 'Sidang Akhir', 'Pendaftaran Bimbingan Akhir'],
          },
          {
            id: 'pendaftaran-sidang-akhir',
            label: 'Pendaftaran Sidang Akhir',
            type: 'item',
            icon: 'doc',
            breadcrumb: ['Layanan Sidang', 'Sidang Akhir', 'Pendaftaran Sidang Akhir'],
          },
          {
            id: 'penyerahan-berkas-sidang-akhir',
            label: 'Penyerahan Berkas Sidang Akhir',
            type: 'item',
            icon: 'doc',
            breadcrumb: ['Layanan Sidang', 'Sidang Akhir', 'Penyerahan Berkas Sidang Akhir'],
          },
          {
            id: 'informasi-sidang-akhir',
            label: 'Informasi Sidang Akhir',
            type: 'item',
            icon: 'doc',
            breadcrumb: ['Layanan Sidang', 'Sidang Akhir', 'Informasi Sidang Akhir'],
          },
        ],
      },
    ],
  },
  {
    id: 'group-layanan-wisuda',
    label: 'Layanan Wisuda',
    icon: 'wisuda',
    defaultOpen: true,
    children: [
      {
        id: 'folder-wisuda',
        label: 'Wisuda',
        type: 'folder',
        defaultOpen: true,
        children: [
          {
            id: 'pendaftaran-wisuda',
            label: 'Pendaftaran Wisuda',
            type: 'item',
            icon: 'doc',
            breadcrumb: ['Layanan Wisuda', 'Wisuda', 'Pendaftaran Wisuda'],
          },
        ],
      },
    ],
  },
];

export function collectDefaultOpenIds(nodes = ULT_MENU_TREE) {
  const openMap = {};
  const walk = (list) => {
    list.forEach((node) => {
      if (node.defaultOpen) {
        openMap[node.id] = true;
      }
      if (node.children && node.children.length > 0) {
        walk(node.children);
      }
    });
  };
  walk(nodes);
  return openMap;
}

export function findMenuItemById(targetId, nodes = ULT_MENU_TREE) {
  for (const node of nodes) {
    if (node.id === targetId) return node;
    if (node.children && node.children.length > 0) {
      const found = findMenuItemById(targetId, node.children);
      if (found) return found;
    }
  }
  return null;
}
