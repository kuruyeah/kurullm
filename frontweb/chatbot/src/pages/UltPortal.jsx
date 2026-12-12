import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  FileSpreadsheet,
  FileText,
  Folder,
  FolderOpen,
  GraduationCap,
  IdCard,
  LogOut,
  Menu,
  MessageSquareText,
  RefreshCw,
  ScrollText,
  User,
  X,
} from 'lucide-react';
import { supabase } from '../SupabaseClient';
import { useModal } from '../components/ModalContext';
import ChatbotWidget from '../components/ChatbotWidget';
import {
  ULT_MENU_TREE,
  collectDefaultOpenIds,
  findMenuItemById,
} from '../config/ultMenus';
import ultLogo from '../assets/Logo ULT Warna.webp';
import '../styles/ult-portal.css';

const DEFAULT_PROFILE_FALLBACK = {
  full_name: 'AMANDA PUSPITA SARI',
  nim: '41523010047',
  email: 'amandapuspitasari066@gmail.com',
  tempat_lahir: 'TANGERANG',
  tanggal_lahir: '2005-06-14',
  phone_number: '081289866436',
  active_phone_number: '081289866436',
  fakultas: 'Fakultas Ilmu Komputer',
  program_studi: 'Teknik Informatika',
  semester: '6',
  jenis_mahasiswa: 'Reguler',
  ipk: '3.91',
  status: 'Aktif',
};

function renderGroupIcon(iconKey) {
  switch (iconKey) {
    case 'user':
      return <User size={16} className="ult-menu-icon" />;
    case 'persuratan':
      return <ScrollText size={16} className="ult-menu-icon" />;
    case 'sidang':
      return <FileSpreadsheet size={16} className="ult-menu-icon" />;
    case 'wisuda':
      return <GraduationCap size={16} className="ult-menu-icon" />;
    default:
      return <FileText size={16} className="ult-menu-icon" />;
  }
}

function renderItemIcon(iconKey) {
  if (iconKey === 'profile-doc') {
    return <IdCard size={15} className="ult-menu-icon" />;
  }
  return <FileText size={15} className="ult-menu-icon" />;
}

function UltPortal() {
  const navigate = useNavigate();
  const { showAlert, showConfirm } = useModal();

  const [loading, setLoading] = useState(true);
  const [user, setUser] = useState(null);
  const [profileForm, setProfileForm] = useState({
    namaLengkap: '',
    nim: '',
    emailSia: '',
    emailAktif: '',
    tempatLahir: '',
    tanggalLahir: '',
    nomorTelepon: '',
    nomorTeleponAktif: '',
    fakultas: '',
    programStudi: '',
    semester: '',
    jenisMahasiswa: '',
    ipk: '',
    status: '',
  });
  const [savedProfileSnapshot, setSavedProfileSnapshot] = useState(null);

  const [activeMenuId, setActiveMenuId] = useState('profile-mahasiswa');
  const [openMenus, setOpenMenus] = useState(() => collectDefaultOpenIds());
  const [isEditingProfile, setIsEditingProfile] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [isSavingProfile, setIsSavingProfile] = useState(false);

  const [avatarMenuOpen, setAvatarMenuOpen] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [chatbotOpen, setChatbotOpen] = useState(false);

  const avatarRef = useRef(null);

  useEffect(() => {
    const handleOutsideClick = (event) => {
      if (avatarRef.current && !avatarRef.current.contains(event.target)) {
        setAvatarMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, []);

  useEffect(() => {
    const loadUserAndProfile = async () => {
      const {
        data: { user: authUser },
      } = await supabase.auth.getUser();

      if (!authUser) {
        navigate('/');
        return;
      }

      setUser(authUser);

      let userRecord = null;
      const { data: byIdData } = await supabase
        .from('users')
        .select('*')
        .eq('id', authUser.id)
        .maybeSingle();

      if (byIdData) {
        userRecord = byIdData;
      } else if (authUser.email) {
        const { data: byEmailData } = await supabase
          .from('users')
          .select('*')
          .eq('email', authUser.email)
          .maybeSingle();
        userRecord = byEmailData;
      }

      const nimValue =
        userRecord?.nim ||
        authUser.user_metadata?.nim ||
        DEFAULT_PROFILE_FALLBACK.nim;
      const fullNameValue =
        userRecord?.full_name ||
        authUser.user_metadata?.full_name ||
        DEFAULT_PROFILE_FALLBACK.full_name;
      const activeEmailValue =
        userRecord?.email || authUser.email || DEFAULT_PROFILE_FALLBACK.email;
      const phoneValue =
        userRecord?.phone_number || DEFAULT_PROFILE_FALLBACK.phone_number;

      const hydratedProfile = {
        namaLengkap: fullNameValue.toUpperCase(),
        nim: nimValue,
        emailSia: userRecord?.email_sia || `${nimValue}@student.mercubuana.ac.id`,
        emailAktif: activeEmailValue,
        tempatLahir: userRecord?.tempat_lahir || DEFAULT_PROFILE_FALLBACK.tempat_lahir,
        tanggalLahir: userRecord?.tanggal_lahir || DEFAULT_PROFILE_FALLBACK.tanggal_lahir,
        nomorTelepon: phoneValue,
        nomorTeleponAktif: userRecord?.active_phone_number || phoneValue,
        fakultas: userRecord?.fakultas || DEFAULT_PROFILE_FALLBACK.fakultas,
        programStudi: userRecord?.program_studi || DEFAULT_PROFILE_FALLBACK.program_studi,
        semester: String(userRecord?.semester ?? DEFAULT_PROFILE_FALLBACK.semester),
        jenisMahasiswa:
          userRecord?.jenis_mahasiswa || DEFAULT_PROFILE_FALLBACK.jenis_mahasiswa,
        ipk: String(userRecord?.ipk ?? DEFAULT_PROFILE_FALLBACK.ipk),
        status: userRecord?.status || DEFAULT_PROFILE_FALLBACK.status,
      };

      setProfileForm(hydratedProfile);
      setSavedProfileSnapshot(hydratedProfile);
      setLoading(false);
    };

    loadUserAndProfile();
  }, [navigate]);

  const avatarInitials = useMemo(() => {
    const cleanName = (profileForm.namaLengkap || 'AM').trim();
    if (cleanName.length >= 2) {
      return cleanName.slice(0, 2).toUpperCase();
    }
    return cleanName.toUpperCase() || 'AM';
  }, [profileForm.namaLengkap]);

  const activeMenuItem = useMemo(
    () => findMenuItemById(activeMenuId),
    [activeMenuId]
  );

  const toggleMenuOpen = (id) => {
    setOpenMenus((prev) => ({
      ...prev,
      [id]: !prev[id],
    }));
  };

  const handleSelectMenu = (id) => {
    setActiveMenuId(id);
    setMobileSidebarOpen(false);
    if (id !== 'profile-mahasiswa') {
      setIsEditingProfile(false);
    }
  };

  const handleSinkronDataSia = async () => {
    setIsSyncing(true);
    setTimeout(async () => {
      setIsSyncing(false);
      await showAlert('Data profil mahasiswa berhasil disinkronkan dengan SIA.', {
        title: 'Sinkron Data SIA',
        variant: 'success',
      });
    }, 600);
  };

  const handleToggleEdit = async () => {
    if (!isEditingProfile) {
      setSavedProfileSnapshot(profileForm);
      setIsEditingProfile(true);
      return;
    }

    setIsSavingProfile(true);
    try {
      if (user?.id) {
        await supabase
          .from('users')
          .update({
            phone_number: profileForm.nomorTeleponAktif,
          })
          .eq('id', user.id);
      }
      setSavedProfileSnapshot(profileForm);
      setIsEditingProfile(false);
      await showAlert('Perubahan data profil berhasil disimpan.', {
        title: 'Profile Diperbarui',
        variant: 'success',
      });
    } catch (err) {
      console.error('Error updating profile:', err);
      await showAlert('Gagal menyimpan perubahan profil.', {
        title: 'Error',
        variant: 'danger',
      });
    } finally {
      setIsSavingProfile(false);
    }
  };

  const handleCancelEdit = () => {
    if (savedProfileSnapshot) {
      setProfileForm(savedProfileSnapshot);
    }
    setIsEditingProfile(false);
  };

  const handleLogout = async () => {
    setAvatarMenuOpen(false);
    const confirmed = await showConfirm('Are you sure you want to log out?', {
      title: 'Log Out',
      confirmText: 'Log Out',
      cancelText: 'Cancel',
      variant: 'danger',
    });

    if (confirmed) {
      await supabase.auth.signOut();
      localStorage.removeItem('userRole');
      navigate('/');
    }
  };

  const renderMenuNodes = (nodes, depth = 1) => {
    return nodes.map((node) => {
      if (node.type === 'folder') {
        const isOpen = !!openMenus[node.id];
        const isActive = activeMenuId === node.id;
        const hasChildren = node.children && node.children.length > 0;

        return (
          <div key={node.id}>
            <button
              type="button"
              className={`ult-menu-folder-btn ${depth >= 2 ? 'nested' : ''} ${
                isActive ? 'active' : ''
              }`}
              onClick={() => {
                toggleMenuOpen(node.id);
                if (node.selectable) {
                  handleSelectMenu(node.id);
                }
              }}
            >
              <span className="ult-menu-row-left">
                {isOpen && hasChildren ? (
                  <FolderOpen size={15} className="ult-menu-icon" />
                ) : (
                  <Folder size={15} className="ult-menu-icon" />
                )}
                <span className="ult-menu-label">{node.label}</span>
              </span>
              {isOpen ? (
                <ChevronUp size={15} className="ult-menu-chevron" />
              ) : (
                <ChevronDown size={15} className="ult-menu-chevron" />
              )}
            </button>

            {isOpen && hasChildren && (
              <div className="ult-menu-children">
                {renderMenuNodes(node.children, depth + 1)}
              </div>
            )}
          </div>
        );
      }

      const isActive = activeMenuId === node.id;
      const depthClass =
        depth === 1 ? '' : depth === 2 ? 'depth-2' : 'depth-3';

      return (
        <button
          key={node.id}
          type="button"
          className={`ult-menu-item-btn ${depthClass} ${
            isActive ? 'active' : ''
          }`}
          onClick={() => handleSelectMenu(node.id)}
        >
          {renderItemIcon(node.icon)}
          <span className="ult-menu-label">{node.label}</span>
        </button>
      );
    });
  };

  if (loading) {
    return (
      <div className="ult-loading-screen">
        <div className="ult-loading-spinner" />
        <span>Memuat Unit Layanan Terpadu...</span>
      </div>
    );
  }

  return (
    <div className="ult-shell">
      {/* TOP BAR */}
      <header className="ult-topbar">
        <div className="ult-topbar-brand">
          <img
            src={ultLogo}
            alt="Unit Layanan Terpadu Universitas Mercu Buana"
            className="ult-brand-logo"
          />
        </div>

        <div className="ult-topbar-main">
          <button
            type="button"
            className="ult-mobile-menu-btn"
            onClick={() => setMobileSidebarOpen((v) => !v)}
            aria-label="Toggle navigation menu"
          >
            {mobileSidebarOpen ? <X size={20} /> : <Menu size={20} />}
          </button>

          <div className="ult-topbar-spacer" />

          <div className="ult-avatar-wrapper" ref={avatarRef}>
            <button
              type="button"
              className="ult-avatar-btn"
              onClick={() => setAvatarMenuOpen((v) => !v)}
              aria-label="User menu"
              title={profileForm.namaLengkap}
            >
              {avatarInitials}
            </button>

            {avatarMenuOpen && (
              <div className="ult-avatar-dropdown">
                <div className="ult-dropdown-header">
                  <p className="ult-dropdown-name">{profileForm.namaLengkap}</p>
                  <p className="ult-dropdown-nim">NIM: {profileForm.nim}</p>
                </div>
                <button
                  type="button"
                  className="ult-dropdown-item"
                  onClick={() => {
                    handleSelectMenu('profile-mahasiswa');
                    setAvatarMenuOpen(false);
                  }}
                >
                  <User size={15} />
                  <span>Profile Mahasiswa</span>
                </button>
                <button
                  type="button"
                  className="ult-dropdown-item danger"
                  onClick={handleLogout}
                >
                  <LogOut size={15} />
                  <span>Logout</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* BODY */}
      <div className="ult-body">
        {mobileSidebarOpen && (
          <div
            className="ult-sidebar-backdrop"
            onClick={() => setMobileSidebarOpen(false)}
          />
        )}

        {/* LEFT SIDEBAR */}
        <aside
          className={`ult-sidebar ${mobileSidebarOpen ? 'mobile-open' : ''}`}
        >
          <nav className="ult-sidebar-nav" aria-label="Menu Layanan ULT">
            {ULT_MENU_TREE.map((group) => {
              const isOpen = !!openMenus[group.id];
              return (
                <div key={group.id} className="ult-menu-group">
                  <button
                    type="button"
                    className="ult-menu-group-header"
                    onClick={() => toggleMenuOpen(group.id)}
                  >
                    <span className="ult-menu-row-left">
                      {renderGroupIcon(group.icon)}
                      <span className="ult-menu-label">{group.label}</span>
                    </span>
                    {isOpen ? (
                      <ChevronUp size={15} className="ult-menu-chevron" />
                    ) : (
                      <ChevronDown size={15} className="ult-menu-chevron" />
                    )}
                  </button>

                  {isOpen && group.children && (
                    <div className="ult-menu-children">
                      {renderMenuNodes(group.children, 1)}
                    </div>
                  )}
                </div>
              );
            })}
          </nav>

          <div className="ult-sidebar-footer">
            <img
              src={ultLogo}
              alt="Unit Layanan Terpadu Universitas Mercu Buana"
              className="ult-sidebar-footer-logo"
            />
          </div>
        </aside>

        {/* MAIN CONTENT AREA */}
        <main className="ult-main">
          {activeMenuId === 'profile-mahasiswa' ? (
            <section className="ult-card">
              <div className="ult-card-header">
                <h1 className="ult-card-title">Detail Profile Mahasiswa</h1>
              </div>

              <div className="ult-card-body">
                <div className="ult-profile-grid">
                  <div className="ult-field-group">
                    <label className="ult-field-label">Nama Lengkap</label>
                    <input
                      type="text"
                      className="ult-field-input"
                      value={profileForm.namaLengkap}
                      readOnly
                    />
                  </div>

                  <div className="ult-field-group">
                    <label className="ult-field-label">NIM</label>
                    <input
                      type="text"
                      className="ult-field-input"
                      value={profileForm.nim}
                      readOnly
                    />
                  </div>

                  <div className="ult-field-group">
                    <label className="ult-field-label">Email SIA</label>
                    <input
                      type="text"
                      className="ult-field-input"
                      value={profileForm.emailSia}
                      readOnly
                    />
                  </div>

                  <div className="ult-field-group">
                    <label className="ult-field-label">Email Aktif</label>
                    <input
                      type="email"
                      className={`ult-field-input ${
                        isEditingProfile ? 'editable' : ''
                      }`}
                      value={profileForm.emailAktif}
                      readOnly={!isEditingProfile}
                      onChange={(e) =>
                        setProfileForm((prev) => ({
                          ...prev,
                          emailAktif: e.target.value,
                        }))
                      }
                    />
                  </div>

                  <div className="ult-field-group">
                    <label className="ult-field-label">Tempat Lahir</label>
                    <input
                      type="text"
                      className="ult-field-input"
                      value={profileForm.tempatLahir}
                      readOnly
                    />
                  </div>

                  <div className="ult-field-group">
                    <label className="ult-field-label">Tanggal Lahir</label>
                    <input
                      type="text"
                      className="ult-field-input"
                      value={profileForm.tanggalLahir}
                      readOnly
                    />
                  </div>

                  <div className="ult-field-group">
                    <label className="ult-field-label">Nomor Telepon</label>
                    <input
                      type="text"
                      className="ult-field-input"
                      value={profileForm.nomorTelepon}
                      readOnly
                    />
                  </div>

                  <div className="ult-field-group">
                    <label className="ult-field-label">Nomor Telepon Aktif</label>
                    <input
                      type="text"
                      className={`ult-field-input ${
                        isEditingProfile ? 'editable' : ''
                      }`}
                      value={profileForm.nomorTeleponAktif}
                      readOnly={!isEditingProfile}
                      onChange={(e) =>
                        setProfileForm((prev) => ({
                          ...prev,
                          nomorTeleponAktif: e.target.value,
                        }))
                      }
                    />
                  </div>

                  <div className="ult-field-group">
                    <label className="ult-field-label">Fakultas</label>
                    <input
                      type="text"
                      className="ult-field-input"
                      value={profileForm.fakultas}
                      readOnly
                    />
                  </div>

                  <div className="ult-field-group">
                    <label className="ult-field-label">Program Studi</label>
                    <input
                      type="text"
                      className="ult-field-input"
                      value={profileForm.programStudi}
                      readOnly
                    />
                  </div>

                  <div className="ult-field-group">
                    <label className="ult-field-label">Semester</label>
                    <input
                      type="text"
                      className="ult-field-input"
                      value={profileForm.semester}
                      readOnly
                    />
                  </div>

                  <div className="ult-field-group">
                    <label className="ult-field-label">Jenis Mahasiswa</label>
                    <input
                      type="text"
                      className="ult-field-input"
                      value={profileForm.jenisMahasiswa}
                      readOnly
                    />
                  </div>

                  <div className="ult-field-group">
                    <label className="ult-field-label">IPK</label>
                    <input
                      type="text"
                      className="ult-field-input"
                      value={profileForm.ipk}
                      readOnly
                    />
                  </div>

                  <div className="ult-field-group">
                    <label className="ult-field-label">Status</label>
                    <input
                      type="text"
                      className="ult-field-input"
                      value={profileForm.status}
                      readOnly
                    />
                  </div>
                </div>

                <div className="ult-card-actions">
                  {isEditingProfile ? (
                    <>
                      <button
                        type="button"
                        className="ult-btn ult-btn-outline"
                        onClick={handleCancelEdit}
                        disabled={isSavingProfile}
                      >
                        Batal
                      </button>
                      <button
                        type="button"
                        className="ult-btn ult-btn-blue"
                        onClick={handleToggleEdit}
                        disabled={isSavingProfile}
                      >
                        {isSavingProfile ? 'Menyimpan...' : 'Simpan'}
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="ult-btn ult-btn-green"
                        onClick={handleSinkronDataSia}
                        disabled={isSyncing}
                      >
                        {isSyncing && (
                          <RefreshCw size={15} className="ult-spin-icon" />
                        )}
                        <span>
                          {isSyncing ? 'Menyinkronkan...' : 'Sinkron Data SIA'}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="ult-btn ult-btn-blue"
                        onClick={handleToggleEdit}
                      >
                        Edit
                      </button>
                    </>
                  )}
                </div>
              </div>
            </section>
          ) : (
            <section className="ult-card">
              <div className="ult-card-header">
                <div>
                  {activeMenuItem?.breadcrumb && (
                    <div className="ult-card-breadcrumb">
                      {activeMenuItem.breadcrumb.map((crumb, idx) => (
                        <span
                          key={crumb}
                          style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
                        >
                          {idx > 0 && <ChevronRight size={13} />}
                          <span>{crumb}</span>
                        </span>
                      ))}
                    </div>
                  )}
                  <h1 className="ult-card-title">
                    {activeMenuItem?.label || 'Layanan ULT'}
                  </h1>
                </div>
                <span className="ult-prototype-badge">Prototype Menu</span>
              </div>

              <div className="ult-card-body">
                <div className="ult-prototype-empty">
                  <div className="ult-prototype-icon-badge">
                    <FileText size={28} />
                  </div>
                  <h3>{activeMenuItem?.label || 'Menu Layanan'}</h3>
                  <p>
                    Halaman ini merupakan bagian dari prototype Unit Layanan
                    Terpadu. Konten, formulir, dan informasi detail untuk menu
                    ini siap ditambahkan sesuai kebutuhan layanan.
                  </p>
                  <button
                    type="button"
                    className="ult-btn ult-btn-blue"
                    onClick={() => setChatbotOpen(true)}
                  >
                    <MessageSquareText size={16} />
                    <span>Tanya Asisten Chatbot ULT</span>
                  </button>
                </div>
              </div>
            </section>
          )}
        </main>
      </div>

      {/* FLOATING CHATBOT LAUNCHER & PANEL */}
      <ChatbotWidget
        user={user}
        isOpen={chatbotOpen}
        onToggle={() => setChatbotOpen((prev) => !prev)}
        onClose={() => setChatbotOpen(false)}
      />
    </div>
  );
}

export default UltPortal;
