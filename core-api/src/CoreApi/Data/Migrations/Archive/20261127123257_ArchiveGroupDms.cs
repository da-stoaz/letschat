using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace CoreApi.Data.Migrations.Archive
{
    /// <inheritdoc />
    public partial class ArchiveGroupDms : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateTable(
                name: "archive_group_conversation",
                columns: table => new
                {
                    id = table.Column<long>(type: "bigint", nullable: false),
                    name = table.Column<string>(type: "text", nullable: true),
                    owner_identity = table.Column<string>(type: "text", nullable: false),
                    created_at = table.Column<long>(type: "bigint", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_archive_group_conversation", x => x.id);
                });

            migrationBuilder.CreateTable(
                name: "archive_group_member",
                columns: table => new
                {
                    member_key = table.Column<string>(type: "text", nullable: false),
                    group_id = table.Column<long>(type: "bigint", nullable: false),
                    user_identity = table.Column<string>(type: "text", nullable: false),
                    added_by = table.Column<string>(type: "text", nullable: false),
                    joined_at = table.Column<long>(type: "bigint", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_archive_group_member", x => x.member_key);
                });

            migrationBuilder.CreateTable(
                name: "archive_group_message",
                columns: table => new
                {
                    id = table.Column<long>(type: "bigint", nullable: false),
                    group_id = table.Column<long>(type: "bigint", nullable: false),
                    sender_identity = table.Column<string>(type: "text", nullable: false),
                    content = table.Column<string>(type: "text", nullable: false),
                    sent_at = table.Column<long>(type: "bigint", nullable: false),
                    edited_at = table.Column<long>(type: "bigint", nullable: true)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_archive_group_message", x => x.id);
                });

            migrationBuilder.CreateIndex(
                name: "IX_archive_group_member_group_id",
                table: "archive_group_member",
                column: "group_id");

            migrationBuilder.CreateIndex(
                name: "IX_archive_group_message_group_id_sent_at",
                table: "archive_group_message",
                columns: new[] { "group_id", "sent_at" });
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "archive_group_conversation");

            migrationBuilder.DropTable(
                name: "archive_group_member");

            migrationBuilder.DropTable(
                name: "archive_group_message");
        }
    }
}
