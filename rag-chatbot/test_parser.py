
from mineru_parserpt2 import process_structured_json

chunks = process_structured_json(
    input_json=r".\test_mineru\output\structured_content.json",
    document_id="DOC_TEST_002",
    version_id="VER_001",
    document_title="Informasi Tugas Akhir Fasilkom",
    category_id="CAT002",
    category_name="Peraturan Akademik",
    file_id="FILE_TEST_002",
    output_json=r".\test_mineru\test_chunks_api.json"
)

print("JUMLAH CHUNKS:", len(chunks))
print("METADATA CHUNK PERTAMA:")
print(chunks[0])
